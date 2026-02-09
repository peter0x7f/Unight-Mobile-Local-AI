require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const db = require('./db');
const auth = require('./auth');
const modelConfig = require('./models_config');

const app = express();
const PORT = process.env.PORT || 8000;
const OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';

// Initialize DB
db.init();

// Middleware
app.use(cors());
app.use(express.json());

// --- Helper Functions (Logic from LocalModelService) ---

function applySystemPrompt(messages, systemPrompt) {
    if (!systemPrompt) return messages;

    const hasSystem = messages.length > 0 && messages[0].role === 'system';

    if (hasSystem) {
        // Replace existing system message
        return [
            { role: 'system', content: systemPrompt },
            ...messages.slice(1)
        ];
    } else {
        // Add new system message
        return [
            { role: 'system', content: systemPrompt },
            ...messages
        ];
    }
}

async function generateEmbedding(text) {
    try {
        const response = await fetch(`${OLLAMA_URL}/api/embeddings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'nomic-embed-text',
                prompt: text
            })
        });
        if (!response.ok) {
            console.error(`Embedding failed: ${response.statusText}`);
            return null;
        }
        const data = await response.json();
        return data.embedding;
    } catch (err) {
        console.error('Embedding error:', err.message);
        return null;
    }
}

// --- Auth Routes ---
// Note: Registration is local-only (use setup-user.js)

app.post('/auth/login', async (req, res) => {
    const { username, password } = req.body;
    console.log('[LOGIN] Attempt:', { username, passwordProvided: !!password });

    if (!username || !password) {
        console.log('[LOGIN] Missing credentials');
        return res.status(400).json({ error: 'Username and password required' });
    }

    try {
        const user = db.getUserByUsername(username);
        if (!user) {
            console.log('[LOGIN] User not found:', username);
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        const valid = await auth.comparePassword(password, user.password_hash);
        if (!valid) {
            console.log('[LOGIN] Invalid password for user:', username);
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        const token = auth.signToken(user);
        console.log('[LOGIN] Success for user:', username);
        res.json({ user: { id: user.id, username: user.username }, token });
    } catch (err) {
        console.error('[LOGIN] Error:', err);
        res.status(500).json({ error: 'Server error' });
    }
});


// --- Public Routes ---

app.get('/health', (req, res) => {
    res.json({ status: 'ok' });
});

// --- Protected Routes ---

app.use('/api', auth.requireAuth);

// Agents
app.post('/api/agents', (req, res) => {
    const { name, type } = req.body;
    if (!name) {
        return res.status(400).json({ error: 'Name is required' });
    }
    const id = uuidv4();
    try {
        const agent = db.createAgent(id, req.user.id, name, type || 'orchestrator');
        res.json(agent);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to create agent' });
    }
});

app.get('/api/agents', (req, res) => {
    try {
        const agents = db.getAgentsForUser(req.user.id);
        res.json(agents);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch agents' });
    }
});

app.get('/api/agents/:id', (req, res) => {
    const { id } = req.params;
    try {
        const agent = db.getAgentById(id);
        if (!agent || agent.user_id !== req.user.id) {
            return res.status(404).json({ error: 'Agent not found' });
        }
        res.json(agent);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch agent' });
    }
});

// Conversations
app.post('/api/conversations', (req, res) => {
    const { title, agent_id } = req.body;
    const id = uuidv4();

    if (agent_id) {
        const agent = db.getAgentById(agent_id);
        if (!agent || agent.user_id !== req.user.id) {
            return res.status(400).json({ error: 'Invalid agent_id' });
        }
    }

    try {
        const conversation = db.createConversation(id, req.user.id, title || null, agent_id);
        res.json(conversation);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to create conversation' });
    }
});


app.get('/api/conversations', (req, res) => {
    try {
        const conversations = db.getConversationsForUser(req.user.id);
        res.json(conversations);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch conversations' });
    }
});

app.get('/api/conversations/:id/messages', (req, res) => {
    const { id } = req.params;
    const { limit } = req.query;

    // Verify ownership
    const conversation = db.getConversationById(id);
    if (!conversation || conversation.user_id !== req.user.id) {
        return res.status(404).json({ error: 'Conversation not found' });
    }

    try {
        const messages = db.getMessagesForConversation(id, limit || 50);
        res.json({ conversation_id: id, messages });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch messages' });
    }
});

// Delete Conversation
app.delete('/api/conversations/:id', (req, res) => {
    const { id } = req.params;

    try {
        // Verify ownership before deleting
        const conversation = db.getConversationById(id);
        if (!conversation) {
            return res.status(404).json({ error: 'Conversation not found' });
        }

        if (conversation.user_id !== req.user.id) {
            return res.status(403).json({ error: 'Unauthorized' });
        }

        // Delete conversation and all associated data
        const deleted = db.deleteConversation(id);

        if (deleted) {
            res.json({
                success: true,
                message: 'Conversation deleted successfully',
                conversation_id: id
            });
        } else {
            res.status(500).json({ error: 'Failed to delete conversation' });
        }
    } catch (err) {
        console.error('Delete conversation error:', err);
        res.status(500).json({
            error: 'Failed to delete conversation',
            details: err.message
        });
    }
});


// Chat Endpoint - Refactored to match LocalModelService logic
app.post('/api/chat', async (req, res) => {
    const { conversation_id, message, model } = req.body;

    if (!conversation_id || !message) {
        return res.status(400).json({ error: 'conversation_id and message required' });
    }

    // Default to env model if not specified, or fallback to first ollama model
    const requestedModel = model || process.env.ROWAN_MODEL || 'llama3.2-latest';

    // Verify ownership
    const conversation = db.getConversationById(conversation_id);
    if (!conversation || conversation.user_id !== req.user.id) {
        return res.status(404).json({ error: 'Conversation not found' });
    }

    try {
        // 1. Save User Message
        const userMsg = db.createMessage(conversation_id, req.user.id, 'user', message);

        // Async: Generate embedding for user message
        generateEmbedding(message).then(embedding => {
            if (embedding) db.storeEmbedding(userMsg.id, embedding);
        });

        // 2. Load History
        const history = db.getMessagesForConversation(conversation_id, 20);
        let messages = history.map(msg => ({
            role: msg.role,
            content: msg.content
        }));

        // 3. Determine Routing (Ollama-only)
        let routeConfig = null;

        if (modelConfig.ollama[requestedModel]) {
            routeConfig = modelConfig.ollama[requestedModel];
        } else {
            // Fallback to direct Ollama model name
            routeConfig = { ollama: requestedModel, max_tokens: 2048 };
        }

        // --- RAG: Retrieve Context ---
        let contextText = '';
        try {
            const queryEmbedding = await generateEmbedding(message);
            if (queryEmbedding) {
                const similarMessages = db.searchSimilarMessages(queryEmbedding, 5);
                const relevant = similarMessages.filter(m => m.conversation_id !== conversation_id && m.similarity > 0.5);

                if (relevant.length > 0) {
                    contextText = relevant.map(m => `[Past ${m.role}]: ${m.content}`).join('\n');
                    console.log(`[RAG] Injected ${relevant.length} memories.`);
                }
            }
        } catch (e) {
            console.error('[RAG] Retrieval failed:', e.message);
        }

        let systemPromptToUse = null;
        if (contextText) {
            systemPromptToUse = `You are a helpful assistant with long-term memory.\n\nRelevant Past Memories:\n${contextText}\n\nAnswer the user's question using these memories if relevant.`;
        }

        let replyContent = '';

        // Apply system prompt logic
        let messagesWithSystem = applySystemPrompt(messages, systemPromptToUse);

        // Force English for DeepSeek
        if (routeConfig.force_english) {
            messagesWithSystem.unshift({
                role: 'system',
                content: 'You are an assistant. Always reply in English.'
            });
        }

        const response = await fetch(`${OLLAMA_URL}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: routeConfig.ollama,
                messages: messagesWithSystem,
                stream: false,
                options: {
                    num_predict: routeConfig.max_tokens || 2048,
                    temperature: 0.7
                }
            })
        });

        if (!response.ok) {
            throw new Error(`Ollama API error: ${response.statusText}`);
        }

        const data = await response.json();
        replyContent = data.message.content;

        // 4. Save Assistant Message
        const assistantMsg = db.createMessage(conversation_id, req.user.id, 'assistant', replyContent);

        // Async: Generate embedding for assistant message
        generateEmbedding(replyContent).then(embedding => {
            if (embedding) db.storeEmbedding(assistantMsg.id, embedding);
        });

        db.updateConversationTimestamp(conversation_id);

        res.json({
            conversation_id,
            reply: replyContent,
            model: requestedModel,
            messages_appended: 2
        });

    } catch (err) {
        console.error('Chat Error:', err);
        console.error('Stack:', err.stack);
        res.status(500).json({
            error: 'Failed to process chat message',
            details: err.message
        });
    }
});


// Streaming chat endpoint
app.post('/api/chat/stream', async (req, res) => {
    const { conversation_id, message, model } = req.body;

    // Setup NDJSON headers
    res.status(200);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    let closed = false;
    res.on('close', () => {
        console.log('[STREAM] Response connection closed');
        closed = true;
    });

    const writeFrame = async (obj) => {
        if (closed) return;
        const ok = res.write(JSON.stringify(obj) + '\n');
        if (!ok) await new Promise((r) => res.once('drain', r));
    };

    if (!conversation_id || !message) {
        await writeFrame({ type: 'error', code: 'MISSING_FIELDS', message: 'Required fields missing' });
        res.end();
        return;
    }

    await writeFrame({ type: 'start', conversation_id, ts: Date.now() });

    try {
        const requestedModel = model || process.env.ROWAN_MODEL || 'llama3.2-latest';
        const conversation = db.getConversationById(conversation_id);

        if (!conversation || conversation.user_id !== req.user.id) {
            await writeFrame({ type: 'error', code: 'NOT_FOUND', message: 'Conversation not found' });
            res.end();
            return;
        }

        const userMsg = db.createMessage(conversation_id, req.user.id, 'user', message);
        generateEmbedding(message).then(emb => {
            if (emb) db.storeEmbedding(userMsg.id, emb);
        });

        const history = db.getMessagesForConversation(conversation_id, 20);
        let messages = history.map(m => ({ role: m.role, content: m.content }));

        let routeConfig = modelConfig.ollama[requestedModel] || { ollama: requestedModel, max_tokens: 2048 };

        // RAG
        let contextText = '';
        try {
            const queryEmb = await generateEmbedding(message);
            if (queryEmb) {
                const similar = db.searchSimilarMessages(queryEmb, 3); // Reduced from 5
                const relevant = similar.filter(m => m.conversation_id !== conversation_id && m.similarity > 0.7); // Increased from 0.5
                if (relevant.length > 0) {
                    contextText = relevant.map(m => {
                        const truncated = m.content.length > 200 ? m.content.substring(0, 200) + '...' : m.content;
                        return `[Past ${m.role}]: ${truncated}`;
                    }).join('\n');
                    console.log('[STREAM] RAG: Using', relevant.length, 'memories, context length:', contextText.length);
                }
            }
        } catch (e) {
            console.error('[RAG] Error:', e.message);
        }

        let systemPrompt = contextText ?
            `You are a helpful assistant with long-term memory.\n\nRelevant Past Memories:\n${contextText}\n\nAnswer using these memories if relevant.` : null;

        let messagesWithSystem = applySystemPrompt(messages, systemPrompt);
        if (routeConfig.force_english) {
            messagesWithSystem.unshift({ role: 'system', content: 'Always reply in English.' });
        }

        // Make streaming request to Ollama using native http
        console.log('[STREAM] Preparing Ollama request...');
        const ollamaUrl = new URL(OLLAMA_URL);
        console.log('[STREAM] Ollama URL:', ollamaUrl.href);
        const requestBody = JSON.stringify({
            model: routeConfig.ollama,
            messages: messagesWithSystem,
            stream: true,
            options: { num_predict: routeConfig.max_tokens || 2048, temperature: 0.7 }
        });
        console.log('[STREAM] Request body size:', requestBody.length);

        console.log('[STREAM] Creating http request...');
        const ollamaReq = http.request({
            hostname: ollamaUrl.hostname,
            port: ollamaUrl.port || 11434,
            path: '/api/chat',
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(requestBody)
            }
        }, (ollamaRes) => {
            console.log('[STREAM] Ollama response received, status:', ollamaRes.statusCode);
            if (ollamaRes.statusCode !== 200) {
                console.error('[STREAM] Ollama error:', ollamaRes.statusCode);
                writeFrame({ type: 'error', code: 'OLLAMA_ERROR', message: 'Ollama request failed' }).then(() => res.end());
                return;
            }

            let seq = 0;
            let fullReply = '';
            let buffer = '';

            ollamaRes.on('data', async (chunk) => {
                console.log('[STREAM] DATA event fired, chunk size:', chunk.length, 'closed:', closed);
                if (closed) {
                    console.log('[STREAM] SKIPPING - client disconnected');
                    return;
                }

                buffer += chunk.toString();
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';

                console.log('[STREAM] Buffer size:', buffer.length, 'Lines to process:', lines.length, 'First line preview:', lines[0]?.substring(0, 60));

                for (const line of lines) {
                    if (!line.trim()) continue;
                    try {
                        const json = JSON.parse(line);
                        console.log('[STREAM] Parsed JSON:', JSON.stringify(json).substring(0, 150));
                        if (json.message && json.message.content) {
                            const token = json.message.content;
                            console.log('[STREAM] Extracted token:', token.substring(0, 50));
                            fullReply += token;
                            await writeFrame({
                                type: 'delta',
                                conversation_id,
                                seq: seq++,
                                delta: token,
                                ts: Date.now()
                            });
                        } else {
                            console.log('[STREAM] No content in message, keys:', Object.keys(json));
                        }
                    } catch (e) {
                        console.error('[STREAM] Parse error:', e.message, 'Line:', line.substring(0, 100));
                    }
                }
            });

            ollamaRes.on('end', async () => {
                console.log('[STREAM] END event fired, fullReply length:', fullReply.length);
                if (fullReply) {
                    const assistantMsg = db.createMessage(conversation_id, req.user.id, 'assistant', fullReply);
                    generateEmbedding(fullReply).then(emb => {
                        if (emb) db.storeEmbedding(assistantMsg.id, emb);
                    });
                    db.updateConversationTimestamp(conversation_id);
                }
                await writeFrame({ type: 'done', conversation_id, ts: Date.now() });
                res.end();
            });

            ollamaRes.on('error', async (err) => {
                console.error('[STREAM] Response error:', err);
                await writeFrame({ type: 'error', code: 'STREAM_ERROR', message: err.message });
                res.end();
            });
        });

        ollamaReq.on('error', async (err) => {
            console.error('[STREAM] Request error:', err);
            await writeFrame({ type: 'error', code: 'REQUEST_ERROR', message: err.message });
            res.end();
        });

        console.log('[STREAM] Writing request body...');
        ollamaReq.write(requestBody);
        console.log('[STREAM] Ending request...');
        ollamaReq.end();
        console.log('[STREAM] Request sent to Ollama.');

    } catch (err) {
        console.error('[STREAM] Fatal error:', err);
        await writeFrame({ type: 'error', code: 'FATAL_ERROR', message: err.message });
        res.end();
    }
});

// --- Model Management Routes ---

// Get available models (from config - Ollama only)
app.get('/api/models/available', (req, res) => {
    try {
        const available = Object.keys(modelConfig.ollama).map(key => ({
            name: key,
            type: 'ollama',
            details: modelConfig.ollama[key]
        }));
        res.json(available);
    } catch (err) {
        res.status(500).json({ error: 'Failed to load available models' });
    }
});

// Get installed models (from Ollama only)
app.get('/api/models/installed', async (req, res) => {
    try {
        const response = await fetch(`${OLLAMA_URL}/api/tags`, { timeout: 3000 });
        if (response.ok) {
            const data = await response.json();
            res.json({
                models: data.models || [],
                ollama_available: true
            });
        } else {
            res.json({
                models: [],
                ollama_available: false,
                error: `Ollama returned ${response.status}`
            });
        }
    } catch (err) {
        res.json({
            models: [],
            ollama_available: false,
            error: err.message
        });
    }
});

// Download model (Trigger Ollama pull)
app.post('/api/models/download', async (req, res) => {
    const { name } = req.body;
    if (!name) return res.status(400).json({ error: 'Model name required' });

    try {
        // Resolve the actual Ollama tag from config if possible
        let ollamaTag = name;
        if (modelConfig.ollama[name]) {
            ollamaTag = modelConfig.ollama[name].ollama;
        }

        fetch(`${OLLAMA_URL}/api/pull`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: ollamaTag, stream: false })
        }).then(async (resp) => {
            if (!resp.ok) console.error('Pull failed', await resp.text());
            else console.log('Pull complete for', ollamaTag);
        }).catch(err => console.error('Pull error', err));

        res.json({
            status: 'download_started',
            message: `Ollama download started for ${ollamaTag}. Check /api/models/installed later.`
        });

    } catch (err) {
        res.status(500).json({ error: 'Failed to trigger Ollama download' });
    }
});

// Download HuggingFace model (separate endpoint with different logic)

// Start Ollama before listening (Windows only)
const startOllama = () => {
    // Only run on Windows
    if (process.platform !== 'win32') {
        console.log('ℹ️  Ollama auto-start is Windows-only. Skipping.');
        return Promise.resolve();
    }

    const ollamaPath = path.join(
        process.env.APPDATA || process.env.USERPROFILE,
        'Local',
        'Programs',
        'Ollama',
        'lib',
        'ollama',
        'app.exe'
    );

    if (!fs.existsSync(ollamaPath)) {
        console.warn(`⚠️  Ollama not found at ${ollamaPath}. Skipping Ollama startup.`);
        return Promise.resolve();
    }

    try {
        console.log('🚀 Starting Ollama...');
        const ollamaProcess = spawn(ollamaPath, [], {
            detached: true,
            stdio: 'ignore'
        });
        ollamaProcess.unref();
        console.log('✓ Ollama process started');
        
        // Give Ollama time to initialize
        return new Promise(resolve => setTimeout(resolve, 2000));
    } catch (err) {
        console.error('Failed to start Ollama:', err.message);
        return Promise.resolve();
    }
};

// Start server
startOllama().then(() => {
    app.listen(PORT, '127.0.0.1', () => {
        console.log(`Rowan Node API running on http://127.0.0.1:${PORT}`);
        console.log(`Public URL configured as: ${process.env.PUBLIC_URL}`);
    });
});

