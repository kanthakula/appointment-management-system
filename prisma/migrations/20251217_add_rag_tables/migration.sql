-- Enable pgvector (no-op if already present)
CREATE EXTENSION IF NOT EXISTS "vector";

-- RAGDocument table
CREATE TABLE "RAGDocument" (
    "id" TEXT NOT NULL,
    "title" TEXT,
    "filename" TEXT NOT NULL,
    "originalName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'processed',
    "error" TEXT,
    "uploadedBy" TEXT,
    "uploadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RAGDocument_pkey" PRIMARY KEY ("id")
);

-- RAGChunk table
CREATE TABLE "RAGChunk" (
    "id" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "chunkIndex" INTEGER NOT NULL,
    "embedding" vector(1536) NOT NULL,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RAGChunk_pkey" PRIMARY KEY ("id")
);

-- Indexes
CREATE INDEX "RAGChunk_documentId_idx" ON "RAGChunk"("documentId");

-- Foreign keys
ALTER TABLE "RAGChunk"
ADD CONSTRAINT "RAGChunk_documentId_fkey"
FOREIGN KEY ("documentId") REFERENCES "RAGDocument"("id") ON DELETE CASCADE ON UPDATE CASCADE;

