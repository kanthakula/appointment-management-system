import React, { useEffect, useState } from 'react'
import { Tooltip } from '@mui/material'
import { useAuth } from '../contexts/AuthContext'

const RAGKnowledgeBase = ({ theme }) => {
  const { isAuthenticated, isAdmin } = useAuth()
  const [documents, setDocuments] = useState([])
  const [loading, setLoading] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')

  const fetchDocuments = async () => {
    if (!isAuthenticated || !isAdmin) {
      setError('Please log in as an administrator to access RAG documents')
      return
    }
    try {
      setLoading(true)
      setError('')
      const res = await fetch('/api/admin/rag/documents', { 
        credentials: 'include',
        headers: {
          'Accept': 'application/json'
        }
      })
      if (res.status === 401) {
        setError('Session expired. Please log in again.')
        setTimeout(() => {
          window.location.href = '/login'
        }, 2000)
        return
      }
      if (!res.ok) {
        const errorData = await res.json().catch(() => ({ error: 'Failed to load documents' }))
        throw new Error(errorData.error || 'Failed to load documents')
      }
      const data = await res.json()
      setDocuments(data.documents || [])
    } catch (err) {
      setError(err.message || 'Failed to load documents')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (isAuthenticated && isAdmin) {
      fetchDocuments()
    }
  }, [isAuthenticated, isAdmin])

  const handleUpload = async (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    
    if (!isAuthenticated || !isAdmin) {
      setError('Please log in as an administrator to upload documents')
      e.target.value = ''
      return
    }
    
    setUploading(true)
    setError('')
    setSuccess('')
    const formData = new FormData()
    formData.append('file', file)
    try {
      const res = await fetch('/api/admin/rag/upload', {
        method: 'POST',
        body: formData,
        credentials: 'include'
        // Note: Do NOT set Content-Type header - browser will set it with boundary
      })
      
      if (res.status === 401) {
        setError('Session expired. Please log in again.')
        setTimeout(() => {
          window.location.href = '/login'
        }, 2000)
        return
      }
      
      const data = await res.json()
      if (!res.ok) {
        // Provide user-friendly error messages
        if (data.error && data.error.includes('token')) {
          throw new Error('Your session has expired. Please log out and log back in, then try uploading again.')
        }
        throw new Error(data.error || 'Upload failed')
      }
      setSuccess('Document uploaded and indexed successfully!')
      setTimeout(() => setSuccess(''), 3000)
      fetchDocuments()
    } catch (err) {
      setError(err.message || 'Upload failed. Please ensure you are logged in and try again.')
    } finally {
      setUploading(false)
      e.target.value = ''
    }
  }

  const handleDelete = async (id) => {
    if (!window.confirm('Delete this document and its indexed data?')) return
    try {
      const res = await fetch(`/api/admin/rag/documents/${id}`, {
        method: 'DELETE',
        credentials: 'include',
        headers: {
          'Accept': 'application/json'
        }
      })
      if (res.status === 401) {
        setError('Session expired. Please log in again.')
        setTimeout(() => {
          window.location.href = '/login'
        }, 2000)
        return
      }
      if (!res.ok) {
        const errorData = await res.json().catch(() => ({ error: 'Delete failed' }))
        throw new Error(errorData.error || 'Delete failed')
      }
      fetchDocuments()
    } catch (err) {
      setError(err.message || 'Delete failed')
    }
  }

  const handleReprocess = async (id) => {
    try {
      const res = await fetch(`/api/admin/rag/documents/${id}/reprocess`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json'
        }
      })
      if (res.status === 401) {
        setError('Session expired. Please log in again.')
        setTimeout(() => {
          window.location.href = '/login'
        }, 2000)
        return
      }
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Reprocess failed')
      setSuccess('Reprocessed successfully')
      setTimeout(() => setSuccess(''), 2500)
      fetchDocuments()
    } catch (err) {
      setError(err.message || 'Reprocess failed')
    }
  }

  const cardStyles = {
    backgroundColor: 'white',
    borderRadius: '8px',
    padding: '1rem',
    boxShadow: '0 2px 8px rgba(0,0,0,0.08)',
    marginTop: '1rem',
    border: `1px solid ${theme?.accentColor || '#e5e7eb'}`
  }

  const badge = (text, color) => (
    <span style={{
      backgroundColor: color,
      color: '#fff',
      padding: '4px 8px',
      borderRadius: '6px',
      fontSize: '12px',
      fontWeight: 700,
      marginLeft: '8px'
    }}>{text}</span>
  )

  return (
    <div style={{ ...cardStyles }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '0.75rem' }}>
        <h3 style={{ margin: 0, color: theme?.primaryColor }}>Knowledge Base (RAG)</h3>
        <Tooltip title="Upload PDFs, DOC/DOCX, PPT/PPTX, XLS/XLSX, TXT. We extract text and index it so booking recommendations can surface guidance about crowds, parking, and events.">
          <span style={{ cursor: 'help', color: theme?.accentColor || '#F59E0B', fontWeight: 700 }}>ⓘ</span>
        </Tooltip>
      </div>

      {error && (
        <div style={{
          backgroundColor: '#FEE2E2',
          color: '#DC2626',
          padding: '0.75rem',
          borderRadius: '6px',
          marginBottom: '0.75rem',
          border: '1px solid #DC2626'
        }}>
          <strong>Error:</strong> {error}
          {error.includes('session') || error.includes('token') || error.includes('log') ? (
            <div style={{ marginTop: '0.5rem', fontSize: '0.9rem' }}>
              <a href="/login" style={{ color: '#DC2626', textDecoration: 'underline' }}>
                Click here to log in again
              </a>
            </div>
          ) : null}
        </div>
      )}
      {success && (
        <div style={{
          backgroundColor: '#D1FAE5',
          color: '#065F46',
          padding: '0.75rem',
          borderRadius: '6px',
          marginBottom: '0.75rem'
        }}>{success}</div>
      )}

      <div style={{
        border: `2px dashed ${theme?.primaryColor || '#4F46E5'}`,
        borderRadius: '8px',
        padding: '1rem',
        textAlign: 'center',
        marginBottom: '1rem',
        background: '#f9fafb'
      }}>
        <p style={{ margin: '0 0 8px 0', color: '#374151' }}>
          Drag & drop or choose a file (max 10MB). Typical docs: 2-10 pages.
        </p>
        <input
          type="file"
          onChange={handleUpload}
          accept=".pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.txt"
          disabled={uploading}
        />
        <div style={{ marginTop: '6px', fontSize: '12px', color: '#6B7280' }}>
          Uploads sync automatically with the vector DB. Reprocess after edits.
        </div>
      </div>

      <div style={{ marginBottom: '0.5rem', color: '#374151', fontSize: '14px' }}>
        <strong>Tip:</strong> Include date/time hints (e.g., "11am-12pm is peak", "Sat 2-4pm long food lines", "Special pooja on Jan 15").
      </div>

      {loading ? (
        <div>Loading documents…</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          {documents.length === 0 && (
            <div style={{ color: '#6B7280' }}>No documents uploaded yet.</div>
          )}
          {documents.map((doc) => (
            <div
              key={doc.id}
              style={{
                border: '1px solid #E5E7EB',
                borderRadius: '8px',
                padding: '0.75rem',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '8px'
              }}
            >
              <div style={{ flex: 1 }}>
                <div style={{ fontWeight: 700, color: theme?.textColor || '#111827' }}>
                  {doc.originalName}
                  {doc.status === 'processed' && badge('Indexed', '#10B981')}
                  {doc.status === 'processing' && badge('Processing', '#F59E0B')}
                  {doc.status === 'failed' && badge('Failed', '#EF4444')}
                </div>
                <div style={{ fontSize: '13px', color: '#6B7280', marginTop: '4px' }}>
                  {(doc.size / 1024).toFixed(1)} KB • {doc.mimeType} • Chunks: {doc.chunkCount || 0}
                </div>
                {doc.error && (
                  <div style={{ fontSize: '12px', color: '#B91C1C', marginTop: '4px' }}>
                    Error: {doc.error}
                  </div>
                )}
              </div>
              <div style={{ display: 'flex', gap: '0.5rem' }}>
                <button
                  onClick={() => handleReprocess(doc.id)}
                  style={{
                    padding: '0.5rem 0.75rem',
                    borderRadius: '6px',
                    border: `1px solid ${theme?.primaryColor || '#4F46E5'}`,
                    color: theme?.primaryColor || '#4F46E5',
                    background: 'white',
                    cursor: 'pointer'
                  }}
                >
                  Reprocess
                </button>
                <button
                  onClick={() => handleDelete(doc.id)}
                  style={{
                    padding: '0.5rem 0.75rem',
                    borderRadius: '6px',
                    border: '1px solid #EF4444',
                    color: '#EF4444',
                    background: 'white',
                    cursor: 'pointer'
                  }}
                >
                  Delete
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export default RAGKnowledgeBase

