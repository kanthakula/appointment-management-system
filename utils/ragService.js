const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const WordExtractor = require('word-extractor');
const xlsx = require('xlsx');
const JSZip = require('jszip');
const { XMLParser } = require('fast-xml-parser');
const { PrismaClient } = require('@prisma/client');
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
    const extractor = new WordExtractor();
    const doc = await extractor.extract(filePath);
    return doc.getBody() || '';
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

    const chunkData = chunks.map((content, idx) => ({
      documentId: doc.id,
      content,
      chunkIndex: idx,
      embedding: embeddings[idx],
      metadata: {
        source: doc.originalName,
        mimeType: doc.mimeType,
        pageHint: idx + 1
      }
    }));

    await prisma.$transaction([
      prisma.rAGChunk.deleteMany({ where: { documentId: doc.id } }),
      prisma.rAGChunk.createMany({ data: chunkData }),
      prisma.rAGDocument.update({
        where: { id: doc.id },
        data: { status: 'processed', error: null }
      })
    ]);

    return { id: doc.id, chunks: chunkData.length };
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

async function queryRAG({ query, limit = 5 }) {
  if (!query || !query.trim()) {
    return [];
  }
  const [queryVector] = await aiService.embed([query]);
  if (!queryVector) return [];

  const vectorString = `[${queryVector.join(',')}]`;
  const rows = await prisma.$queryRawUnsafe(
    `SELECT id, "documentId", content, metadata, 1 - (embedding <=> '${vectorString}'::vector) AS similarity
     FROM "RAGChunk"
     ORDER BY embedding <-> '${vectorString}'::vector
     LIMIT ${Math.max(1, Math.min(limit, 20))};`
  );

  const docIds = [...new Set(rows.map((r) => r.documentId))];
  const docs = await prisma.rAGDocument.findMany({
    where: { id: { in: docIds } },
    select: { id: true, originalName: true, title: true }
  });
  const docMap = docs.reduce((acc, d) => ({ ...acc, [d.id]: d }), {});

  return rows.map((row) => ({
    id: row.id,
    documentId: row.documentId,
    content: row.content,
    metadata: row.metadata,
    similarity: Number(row.similarity) || 0,
    documentTitle: docMap[row.documentId]?.title || docMap[row.documentId]?.originalName || 'Document'
  }));
}

module.exports = {
  ingestDocument,
  deleteDocument,
  reprocessDocument,
  listDocuments,
  queryRAG,
  ensureDirExists,
  RAG_UPLOAD_DIR,
  MAX_FILE_BYTES
};

