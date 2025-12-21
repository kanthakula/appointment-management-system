const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const xlsx = require('xlsx');
const JSZip = require('jszip');
const { XMLParser } = require('fast-xml-parser');
const { PrismaClient } = require('@prisma/client');
const { nanoid } = require('nanoid');
const pg = require('pg');
const aiService = require('./aiService');

const prisma = new PrismaClient();

const MAX_FILE_BYTES = parseInt(process.env.RAG_MAX_FILE_BYTES || `${10 * 1024 * 1024}`, 10); // 10MB
const RAG_UPLOAD_DIR = path.join(__dirname, '..', 'public', 'uploads', 'rag');

async function ensureDirExists(dirPath) {
  await fsp.mkdir(dirPath, { recursive: true });
}

function chunkText(text, chunkSize = 800, overlap = 120) {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n').replace(/\n{2,}/g, '\n\n');
  const sentences = normalized.split(/(?<=[.?!])\s+|\n{2,}/).filter(Boolean);

  const chunks = [];
  let current = '';
  for (const sentence of sentences) {
    if ((current + ' ' + sentence).length > chunkSize && current.length > 0) {
      chunks.push(current.trim());
      const overlapText = current.slice(-overlap);
      current = overlapText + ' ' + sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  if (current.trim()) {
    chunks.push(current.trim());
  }
  return chunks;
}

async function extractPptxText(filePath) {
  const buffer = await fsp.readFile(filePath);
  const zip = await JSZip.loadAsync(buffer);
  const parser = new XMLParser({ ignoreAttributes: false, textNodeName: 'text' });
  const slideTexts = [];

  const slideFiles = Object.keys(zip.files).filter((f) => f.startsWith('ppt/slides/slide') && f.endsWith('.xml'));
  for (const slideFile of slideFiles) {
    const xml = await zip.files[slideFile].async('string');
    const parsed = parser.parse(xml);
    const texts = [];

    function traverse(node) {
      if (!node) return;
      if (typeof node === 'string') {
        texts.push(node);
      } else if (typeof node === 'object') {
        for (const key of Object.keys(node)) {
          traverse(node[key]);
        }
      }
    }

    traverse(parsed);
    if (texts.length) {
      slideTexts.push(texts.join(' ').replace(/\s+/g, ' ').trim());
    }
  }

  return slideTexts.join('\n\n');
}

async function extractXlsxText(filePath) {
  const workbook = xlsx.readFile(filePath, { cellDates: false });
  const pieces = [];
  workbook.SheetNames.forEach((sheetName) => {
    const sheet = workbook.Sheets[sheetName];
    const json = xlsx.utils.sheet_to_json(sheet, { header: 1, raw: false });
    const rows = json
      .map((row) => row.filter(Boolean).join(' | '))
      .filter(Boolean);
    if (rows.length) {
      pieces.push(`Sheet: ${sheetName}\n${rows.join('\n')}`);
    }
  });
  return pieces.join('\n\n');
}

async function extractText(filePath, mimeType) {
  const ext = path.extname(filePath).toLowerCase();
  if (mimeType?.includes('pdf') || ext === '.pdf') {
    const buffer = await fsp.readFile(filePath);
    const parsed = await pdfParse(buffer);
    return parsed.text || '';
  }

  if (ext === '.docx' || mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    const result = await mammoth.extractRawText({ path: filePath });
    return result.value || '';
  }

  if (ext === '.doc') {
    throw new Error('Legacy .doc files are not supported. Please upload as .docx');
  }

  if (ext === '.pptx' || mimeType === 'application/vnd.openxmlformats-officedocument.presentationml.presentation') {
    return await extractPptxText(filePath);
  }

  if (ext === '.ppt') {
    throw new Error('Legacy .ppt files are not supported. Please upload as .pptx');
  }

  if (ext === '.xls' || ext === '.xlsx' || mimeType?.includes('sheet')) {
    return await extractXlsxText(filePath);
  }

  if (ext === '.txt' || mimeType?.startsWith('text/')) {
    return await fsp.readFile(filePath, 'utf8');
  }

  throw new Error('Unsupported file type for RAG ingestion');
}

async function ingestDocument(file, { uploadedBy } = {}) {
  await ensureDirExists(RAG_UPLOAD_DIR);

  if (!file) {
    throw new Error('No file provided');
  }
  if (file.size > MAX_FILE_BYTES) {
    throw new Error(`File too large. Max allowed is ${Math.floor(MAX_FILE_BYTES / (1024 * 1024))}MB`);
  }

  // Persist file into rag folder (multer already writes there)
  const doc = await prisma.rAGDocument.create({
    data: {
      filename: file.filename,
      originalName: file.originalname || file.filename,
      mimeType: file.mimetype || 'application/octet-stream',
      size: file.size,
      status: 'processing',
      uploadedBy: uploadedBy || null,
      title: file.originalname || file.filename
    }
  });

  try {
    const text = await extractText(file.path, file.mimetype);
    if (!text || text.trim().length === 0) {
      throw new Error('Could not extract any text from the file');
    }

    const chunks = chunkText(text);
    if (chunks.length === 0) {
      throw new Error('No content chunks generated');
    }

    const embeddings = await aiService.embed(chunks);
    if (!embeddings || embeddings.length !== chunks.length) {
      throw new Error('Failed to generate embeddings for all chunks');
    }

    // Delete existing chunks first
    await prisma.rAGChunk.deleteMany({ where: { documentId: doc.id } });

    // Create chunks individually (createMany doesn't work with Unsupported vector types)
    // Use raw SQL for vector inserts to avoid Prisma limitations
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    
    try {
      for (let idx = 0; idx < chunks.length; idx++) {
        const embedding = embeddings[idx];
        const vectorString = `[${embedding.join(',')}]`;
        const metadata = {
          source: doc.originalName,
          mimeType: doc.mimeType,
          pageHint: idx + 1
        };
        
        await pool.query(
          `INSERT INTO "RAGChunk" (id, "documentId", content, "chunkIndex", embedding, metadata, "createdAt")
           VALUES ($1, $2, $3, $4, $5::vector, $6::jsonb, NOW())`,
          [
            nanoid(),
            doc.id,
            chunks[idx],
            idx,
            vectorString,
            JSON.stringify(metadata)
          ]
        );
      }
    } finally {
      await pool.end();
    }

    // Update document status
    await prisma.rAGDocument.update({
      where: { id: doc.id },
      data: { status: 'processed', error: null }
    });

    return { id: doc.id, chunks: chunks.length };
  } catch (error) {
    await prisma.rAGDocument.update({
      where: { id: doc.id },
      data: { status: 'failed', error: error.message }
    });
    throw error;
  }
}

async function deleteDocument(documentId) {
  const doc = await prisma.rAGDocument.findUnique({ where: { id: documentId } });
  if (!doc) return;
  const filePath = path.join(RAG_UPLOAD_DIR, doc.filename);
  await prisma.rAGChunk.deleteMany({ where: { documentId } });
  await prisma.rAGDocument.delete({ where: { id: documentId } });
  try {
    await fsp.unlink(filePath);
  } catch (e) {
    // ignore file missing
  }
}

async function reprocessDocument(documentId) {
  const doc = await prisma.rAGDocument.findUnique({ where: { id: documentId } });
  if (!doc) {
    throw new Error('Document not found');
  }
  const filePath = path.join(RAG_UPLOAD_DIR, doc.filename);
  const stat = await fsp.stat(filePath);
  const file = {
    path: filePath,
    filename: doc.filename,
    originalname: doc.originalName,
    mimetype: doc.mimeType,
    size: stat.size
  };
  await prisma.rAGDocument.update({
    where: { id: doc.id },
    data: { status: 'processing', error: null }
  });
  return ingestDocument(file, { uploadedBy: doc.uploadedBy });
}

async function listDocuments() {
  const docs = await prisma.rAGDocument.findMany({
    orderBy: { uploadedAt: 'desc' },
    include: { _count: { select: { chunks: true } } }
  });
  return docs.map((d) => ({
    ...d,
    chunkCount: d._count?.chunks || 0
  }));
}

/**
 * Filter out sentences about other days from text
 * Removes sentences that mention days other than the requested day
 */
function filterIrrelevantSentences(text, requestedDay) {
  if (!text || !requestedDay) return text;
  
  const requestedDayLower = requestedDay.toLowerCase();
  const otherDays = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
    .filter(day => day !== requestedDayLower);
  
  // Split text into sentences
  const sentences = text.split(/[.!?]+/).filter(s => s.trim().length > 0);
  
  const relevantSentences = sentences.filter(sentence => {
    const sentenceLower = sentence.toLowerCase();
    
    // Check if sentence mentions the requested day
    const mentionsRequestedDay = new RegExp(`\\b${requestedDayLower}s?\\b`, 'i').test(sentenceLower);
    
    // Check if sentence mentions other days
    const mentionsOtherDays = otherDays.some(day => {
      const dayPattern = new RegExp(`\\b${day}s?\\b`, 'i');
      return dayPattern.test(sentenceLower);
    });
    
    // Keep sentence if:
    // 1. It mentions the requested day, OR
    // 2. It doesn't mention any specific day (general information)
    // Exclude if it mentions other days but NOT the requested day
    if (mentionsOtherDays && !mentionsRequestedDay) {
      return false;
    }
    
    return true;
  });
  
  // Rejoin sentences
  return relevantSentences.join('. ').trim() || text;
}

/**
 * Clean and correct text using LLM
 * Fixes typos, grammar, and formats text for better readability
 * Also filters out irrelevant day information
 */
async function cleanAndFormatText(text, context = {}) {
  if (!text || !text.trim()) return text;
  
  // First, filter out sentences about other days
  let filteredText = text;
  if (context.dayOfWeek) {
    filteredText = filterIrrelevantSentences(text, context.dayOfWeek);
    
    // If filtering removed everything, keep original (might be general info)
    if (!filteredText.trim()) {
      filteredText = text;
    }
  }
  
  try {
    if (!aiService || !aiService.generate) {
      // If AI service not available, return filtered text
      return filteredText;
    }

    const prompt = `Correct any typos, fix grammar, and improve formatting in this text. Keep the meaning and all factual information exactly the same. Only fix spelling, grammar, and formatting issues. Return the corrected text only, no explanations.

Original text:
${filteredText}

Corrected text:`;

    const cleaned = await aiService.generate(prompt, { 
      model: 'gpt-4o-mini',
      temperature: 0.3,
      max_tokens: 500
    });
    
    return cleaned.trim() || filteredText;
  } catch (error) {
    console.error('Text cleaning error:', error);
    // Return filtered text if cleaning fails
    return filteredText;
  }
}

/**
 * Filter and rank RAG results by relevance
 * Only returns results that are actually relevant to the query
 */
async function filterRelevantInsights(insights, query, context = {}) {
  if (!insights || insights.length === 0) return [];
  
  try {
    // Filter by similarity threshold (only keep results with > 0.5 similarity)
    const threshold = 0.5;
    const highSimilarity = insights.filter(insight => insight.similarity >= threshold);
    
    if (highSimilarity.length === 0) {
      // If no high similarity results, return top 2 even if below threshold
      return insights.slice(0, 2);
    }

    // If we have context (date, time, day of week), use LLM to filter relevance
    if (context.date || context.time || context.dayOfWeek) {
      // Pre-filter: Exclude obvious mismatches based on day of week
      let preFiltered = highSimilarity;
      if (context.dayOfWeek) {
        const requestedDay = context.dayOfWeek.toLowerCase();
        const otherDays = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
          .filter(day => day !== requestedDay);
        
        // Exclude insights that mention other days but not the requested day
        preFiltered = highSimilarity.filter(insight => {
          const contentLower = insight.content.toLowerCase();
          const mentionsRequestedDay = contentLower.includes(requestedDay);
          const mentionsOtherDays = otherDays.some(day => contentLower.includes(day));
          
          // If it mentions other days but NOT the requested day, exclude it
          if (mentionsOtherDays && !mentionsRequestedDay) {
            return false;
          }
          return true;
        });
        
        // If pre-filtering removed everything, keep original
        if (preFiltered.length === 0) {
          preFiltered = highSimilarity;
        }
      }

      const contextPrompt = `You are filtering RAG insights to show ONLY information relevant to the user's specific booking request. Be VERY strict - exclude anything not directly related.

CRITICAL RULES:
- If user asks about a specific day (e.g., "Saturday"), EXCLUDE insights that mention other days (e.g., "Thursday", "Tuesday") unless they ALSO mention the requested day
- If user asks about a specific time, EXCLUDE insights about other times unless they're directly relevant
- EXCLUDE general information that doesn't match the specific date/time/day requested
- Only include insights that are DIRECTLY relevant to: ${context.dayOfWeek || 'any day'} ${context.date ? `on ${context.date}` : ''} ${context.time ? `at ${context.time}` : ''}

User query: "${query}"

Context:
- Day of week: ${context.dayOfWeek || 'any day'}
- Date: ${context.date || 'any date'}
- Time: ${context.time || 'any time'}

Insights to evaluate (return ONLY indices of relevant ones):
${preFiltered.map((insight, idx) => `${idx}. ${insight.content.substring(0, 300)}${insight.content.length > 300 ? '...' : ''}`).join('\n\n')}

Return a JSON object with a "relevantIndices" array containing ONLY the indices (numbers) of insights that are DIRECTLY relevant to the user's specific day/date/time. 
- If an insight mentions "Thursday" but user asked about "Saturday", EXCLUDE it
- If an insight mentions "Tuesday" but user asked about "Saturday", EXCLUDE it
- Only include insights that match the requested day/date/time

If none are relevant, return {"relevantIndices": []}.

Example response: {"relevantIndices": [0, 2]}`;

      try {
        const relevanceFilter = await aiService.generateJSON(contextPrompt, { 
          model: 'gpt-4o-mini',
          temperature: 0.1  // Lower temperature for more strict filtering
        });
        
        // Handle both array and object responses
        let relevantIndices = [];
        if (Array.isArray(relevanceFilter)) {
          relevantIndices = relevanceFilter;
        } else if (relevanceFilter && Array.isArray(relevanceFilter.relevantIndices)) {
          relevantIndices = relevanceFilter.relevantIndices;
        }
        
        if (relevantIndices.length > 0) {
          const filtered = relevantIndices
            .filter(idx => typeof idx === 'number' && idx >= 0 && idx < preFiltered.length)
            .map(idx => preFiltered[idx])
            .filter(Boolean);
          
          if (filtered.length > 0) {
            return filtered.slice(0, 3);
          }
        }
        
        // If LLM filtering returned empty, return empty array (don't show irrelevant info)
        return [];
      } catch (err) {
        console.error('Relevance filtering error:', err);
        // If filtering fails, use pre-filtered results (which already excluded obvious mismatches)
        return preFiltered.slice(0, 2);
      }
    }

    // Return top results by similarity (only if no context filtering was applied)
    return highSimilarity.slice(0, 3);
  } catch (error) {
    console.error('Filter insights error:', error);
    // Fallback: return top 2 by similarity
    return insights.slice(0, 2);
  }
}

async function queryRAG({ query, limit = 5, context = {} } = {}) {
  try {
    if (!query || !query.trim()) {
      console.log('RAG query: Empty or missing query');
      return [];
    }

    // Check if aiService is available
    if (!aiService || !aiService.embed) {
      console.error('RAG query: aiService or aiService.embed is not available');
      return [];
    }

    // Generate embedding for the query
    const embeddings = await aiService.embed([query]);
    if (!embeddings || embeddings.length === 0 || !embeddings[0]) {
      console.error('RAG query: Failed to generate embedding');
      return [];
    }

    const queryVector = embeddings[0];
    if (!Array.isArray(queryVector) || queryVector.length === 0) {
      console.error('RAG query: Invalid embedding vector');
      return [];
    }

    const vectorString = `[${queryVector.join(',')}]`;
    
    // Check if there are any chunks in the database
    const chunkCount = await prisma.rAGChunk.count();
    if (chunkCount === 0) {
      console.log('RAG query: No chunks found in database');
      return [];
    }

    // Get more results initially for filtering
    const rows = await prisma.$queryRawUnsafe(
      `SELECT id, "documentId", content, metadata, 1 - (embedding <=> '${vectorString}'::vector) AS similarity
       FROM "RAGChunk"
       ORDER BY embedding <-> '${vectorString}'::vector
       LIMIT ${Math.max(1, Math.min(limit * 2, 20))};`
    );

    if (!rows || rows.length === 0) {
      console.log('RAG query: No matching chunks found');
      return [];
    }

    const docIds = [...new Set(rows.map((r) => r.documentId))];
    const docs = await prisma.rAGDocument.findMany({
      where: { id: { in: docIds } },
      select: { id: true, originalName: true, title: true }
    });
    const docMap = docs.reduce((acc, d) => ({ ...acc, [d.id]: d }), {});

    // Map raw results
    const rawInsights = rows.map((row) => ({
      id: row.id,
      documentId: row.documentId,
      content: row.content,
      metadata: row.metadata,
      similarity: Number(row.similarity) || 0,
      documentTitle: docMap[row.documentId]?.title || docMap[row.documentId]?.originalName || 'Document'
    }));

    // Filter for relevance based on context
    const relevantInsights = await filterRelevantInsights(rawInsights, query, context);

    // Post-filter: Double-check for day mismatches after LLM filtering
    let finalInsights = relevantInsights;
    if (context.dayOfWeek) {
      const requestedDay = context.dayOfWeek.toLowerCase();
      const otherDays = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
        .filter(day => day !== requestedDay);
      
      finalInsights = relevantInsights.filter(insight => {
        const contentLower = insight.content.toLowerCase();
        const mentionsRequestedDay = contentLower.includes(requestedDay);
        const mentionsOtherDays = otherDays.some(day => {
          // Check for day mentions (e.g., "Thursdays", "Thursday", "on Thursday")
          const dayPattern = new RegExp(`\\b${day}s?\\b`, 'i');
          return dayPattern.test(contentLower);
        });
        
        // If it mentions other days but NOT the requested day, exclude it
        if (mentionsOtherDays && !mentionsRequestedDay) {
          return false;
        }
        return true;
      });
    }

    // Clean and format text using LLM, with context for day filtering
    const cleanedInsights = await Promise.all(
      finalInsights.map(async (insight) => {
        // First apply sentence-level filtering to remove sentences about other days
        let filteredContent = insight.content;
        if (context.dayOfWeek) {
          filteredContent = filterIrrelevantSentences(insight.content, context.dayOfWeek);
          
          // If filtering removed everything, skip this insight
          if (!filteredContent.trim()) {
            return null;
          }
          
          // Additional check: if content still mentions other days, use LLM to extract only relevant parts
          const requestedDayLower = context.dayOfWeek.toLowerCase();
          const otherDays = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
            .filter(day => day !== requestedDayLower);
          
          const mentionsOtherDays = otherDays.some(day => {
            const dayPattern = new RegExp(`\\b${day}s?\\b`, 'i');
            return dayPattern.test(filteredContent.toLowerCase());
          });
          
          // If still mentions other days, use LLM to extract only relevant sentences
          if (mentionsOtherDays && aiService && aiService.generate) {
            try {
              const extractionPrompt = `Extract ONLY the sentences from this text that are relevant to ${context.dayOfWeek}. Remove any sentences that mention other days (Monday, Tuesday, Wednesday, Thursday, Friday, Sunday) unless they also mention ${context.dayOfWeek}.

Text:
${filteredContent}

Return only the relevant sentences about ${context.dayOfWeek}. If no sentences are relevant to ${context.dayOfWeek}, return "NO_RELEVANT_CONTENT".`;

              const extracted = await aiService.generate(extractionPrompt, {
                model: 'gpt-4o-mini',
                temperature: 0.1,
                max_tokens: 300
              });
              
              if (extracted && extracted.trim() && !extracted.includes('NO_RELEVANT_CONTENT')) {
                filteredContent = extracted.trim();
              } else {
                // No relevant content found
                return null;
              }
            } catch (err) {
              console.error('LLM extraction error:', err);
              // Continue with sentence-filtered content
            }
          }
        }
        
        // Then clean and format
        const cleanedContent = await cleanAndFormatText(filteredContent, context);
        
        // Skip if cleaning resulted in empty content
        if (!cleanedContent.trim()) {
          return null;
        }
        
        return {
          ...insight,
          content: cleanedContent
        };
      })
    );

    // Filter out null results
    return cleanedInsights.filter(insight => insight !== null && insight.content.trim().length > 0);
  } catch (error) {
    console.error('RAG query error:', error);
    // Return empty array instead of throwing to prevent breaking the natural language flow
    return [];
  }
}

module.exports = {
  ingestDocument,
  deleteDocument,
  reprocessDocument,
  listDocuments,
  queryRAG,
  cleanAndFormatText,
  filterRelevantInsights,
  ensureDirExists,
  RAG_UPLOAD_DIR,
  MAX_FILE_BYTES
};

