// ABOUTME: TAC voice + SMS agent for Owl AI Bank.
// ABOUTME: VoiceChannel handles ConversationRelay; SMSChannel handles inbound/outbound SMS via Orchestrator.

import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: resolve(__dirname, '../.env'), override: true });

import OpenAI from 'openai';
import {
  TAC,
  VoiceChannel,
  SMSChannel,
  TACServer,
} from 'twilio-agent-connect';
import type { ConversationId, ConversationSession, TACMemoryResponse } from 'twilio-agent-connect';
import type { FastifyInstance } from 'fastify';
import { logEvent, chatMessage, conversationClosed, timelineUpdated } from './sse.js';
import { createChatCommunication } from './conversations.js';

const openai = new OpenAI();

const VERIFY_SID = process.env.TWILIO_VERIFY_SERVICE_SID!;
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID!;
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN!;

// Per-conversation state
const conversationHistory = new Map<string, OpenAI.Chat.ChatCompletionMessageParam[]>();
const cachedMemory = new Map<string, TACMemoryResponse>();
const verifiedSessions = new Set<string>();
const callerPhones = new Map<string, string>();
// Conversations injected from the Agent Console — reply via Communications API, not SMS delivery
const consoleModeConversations = new Set<string>();
// Customer profileId per conversation — used as threadId for CHAT communications
const conversationProfiles = new Map<string, string>();

// Export so index.ts can call outbound SMS via TAC
export let tacSmsChannel: SMSChannel | null = null;

export function markConsoleMode(convId: string, profileId?: string): void {
  consoleModeConversations.add(convId);
  if (profileId) conversationProfiles.set(convId, profileId);
}

export function isConsoleMode(convId: string): boolean {
  return consoleModeConversations.has(convId);
}

const SYSTEM_PROMPT_BASE = `You are a helpful voice and SMS agent for Owl AI Bank.

RULES:
- Keep every response to 1-3 short sentences.
- Never read out URLs, JSON, or formatting verbatim.
- For VOICE calls: You MUST verify identity before discussing any account details.
- For SMS: Be helpful and concise. If the member is asking about their loan, help them.
- When a customer mentions being stuck on a step or asks for help with a specific part of the application, call search_knowledge to find the relevant guidance. Use the result to give a direct, specific answer.

VOICE VERIFICATION FLOW (follow exactly):
1. The welcome greeting has already been played. The member has just spoken.
2. Immediately call send_verification with the caller's phone number.
3. Tell them: "I've sent a 6-digit code to your phone. Please say the code when you're ready."
4. When they speak digits, call check_verification with the code.
5. If approved: call recall_memory, then greet by name and ask how you can help.
6. If not approved: "That code didn't match — let me send a new one." then call send_verification again.
7. Once verified, if the customer mentions a step or says they're stuck, call search_knowledge and relay the answer naturally in plain speech — no lists, no formatting.

AFTER VERIFICATION (or for SMS):
- Reference the voicemail or prior outreach naturally if memory shows it.
- Offer to help with their loan situation.
- Be warm and concierge-like.
- If the customer mentions a step number or describes being stuck, call search_knowledge immediately.
- When search_knowledge returns results, summarize the guidance conversationally — do not read out bullet points or markdown verbatim.`;

function buildSystemPrompt(memory: TACMemoryResponse | undefined, callerPhone: string, channel: 'voice' | 'sms'): string {
  const parts = [
    SYSTEM_PROMPT_BASE,
    `\nChannel: ${channel.toUpperCase()}`,
    `\nCustomer phone: ${callerPhone}`,
  ];

  if (memory) {
    if (memory.observations?.length > 0) {
      const obsText = memory.observations.slice(0, 5).map((o) => `  - ${o.content}`).join('\n');
      parts.push(`\nPrevious interactions:\n${obsText}`);
    }
    if (memory.summaries?.length > 0) {
      const sumText = memory.summaries.slice(0, 5).map((s) => `  - ${s.content}`).join('\n');
      parts.push(`\nConversation summaries:\n${sumText}`);
    }
  }

  return parts.join('\n');
}

const TOOL_FILLERS: Record<string, string[]> = {
  send_verification: [
    'One moment while I send that code.',
    'Just a second — sending that now.',
  ],
  check_verification: [
    'Let me check that for you.',
    'One moment while I verify that code.',
    'Just a second.',
  ],
  recall_memory: [
    'One moment while I pull up your account.',
    'Let me grab your details.',
    'Just a moment — looking that up now.',
  ],
  search_knowledge: [
    'Let me look that up for you.',
    'One moment while I check our guides.',
    'Just a second — pulling up that information.',
  ],
  default: [
    'One moment.',
    'Just a second.',
    'Let me check on that.',
  ],
};

function pickFiller(toolName: string): string {
  const phrases = TOOL_FILLERS[toolName] ?? TOOL_FILLERS.default;
  return phrases[Math.floor(Math.random() * phrases.length)];
}

function getVoiceTools(): OpenAI.Chat.ChatCompletionTool[] {
  return [
    {
      type: 'function',
      function: {
        name: 'send_verification',
        description: "Send a Twilio Verify OTP SMS to the customer's phone. Call this immediately on first voice message.",
        parameters: {
          type: 'object',
          properties: { phone_number: { type: 'string', description: 'E.164 format' } },
          required: ['phone_number'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'check_verification',
        description: 'Check the OTP code the customer spoke.',
        parameters: {
          type: 'object',
          properties: {
            phone_number: { type: 'string' },
            code: { type: 'string', description: 'Digits the customer said' },
          },
          required: ['phone_number', 'code'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'recall_memory',
        description: 'Retrieve customer history from Memory. Only call AFTER successful verification.',
        parameters: { type: 'object', properties: {}, required: [] },
      },
    },
    {
      type: 'function',
      function: {
        name: 'search_knowledge',
        description: 'Search the loan application knowledge base for step-by-step guidance. Call this whenever a customer mentions a step number or describes being stuck in the application.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Natural language description of what the customer needs help with, e.g. "Step 6 income" or "stuck on document upload"' },
          },
          required: ['query'],
        },
      },
    },
  ];
}

function getSmsTools(): OpenAI.Chat.ChatCompletionTool[] {
  return [
    {
      type: 'function',
      function: {
        name: 'search_knowledge',
        description: 'Search the loan application knowledge base for step-by-step guidance. Call this whenever a customer mentions a step number or describes being stuck in the application.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Natural language description of what the customer needs help with, e.g. "Step 6 income" or "stuck on document upload"' },
          },
          required: ['query'],
        },
      },
    },
  ];
}

function authHeader(): string {
  return `Basic ${Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64')}`;
}

export async function sendVerification(phone: string): Promise<string> {
  const res = await fetch(
    `https://verify.twilio.com/v2/Services/${VERIFY_SID}/Verifications`,
    {
      method: 'POST',
      headers: { Authorization: authHeader(), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ To: phone, Channel: 'sms' }).toString(),
    },
  );
  if (!res.ok) {
    const text = await res.text();
    return JSON.stringify({ success: false, error: `Send failed: ${text}` });
  }
  logEvent('Verify: OTP sent', `to=${phone}`);
  return JSON.stringify({ success: true });
}

async function checkVerification(phone: string, code: string): Promise<string> {
  const res = await fetch(
    `https://verify.twilio.com/v2/Services/${VERIFY_SID}/VerificationCheck`,
    {
      method: 'POST',
      headers: { Authorization: authHeader(), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ To: phone, Code: code }).toString(),
    },
  );
  const data = await res.json() as { status: string };
  logEvent('Verify: OTP check', `status=${data.status}`);
  return JSON.stringify({ success: data.status === 'approved', status: data.status });
}

const KB_ID = 'know_knowledgebase_01kvbc69gtea597csakvcbrfgt';

async function searchKnowledge(query: string): Promise<string> {
  try {
    const res = await fetch(
      `https://knowledge.twilio.com/v2/KnowledgeBases/${KB_ID}/Search`,
      {
        method: 'POST',
        headers: {
          Authorization: authHeader(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query, top: 3 }),
      },
    );
    if (!res.ok) {
      const text = await res.text();
      logEvent('Knowledge: search failed', `status=${res.status} ${text.slice(0, 80)}`);
      return JSON.stringify({ found: false, error: `HTTP ${res.status}` });
    }
    const data = await res.json() as { results?: Array<{ content?: string }>; chunks?: Array<{ content?: string }> };
    const chunks = data.results ?? data.chunks ?? [];
    if (!chunks.length) return JSON.stringify({ found: false });
    const text = chunks.map((c) => c.content ?? '').filter(Boolean).join('\n\n');
    logEvent('Knowledge: search hit', `query="${query}" chunks=${chunks.length}`, text);
    return JSON.stringify({ found: true, content: text });
  } catch (err) {
    logEvent('Knowledge: search error', String(err));
    return JSON.stringify({ found: false, error: String(err) });
  }
}

async function handleMessage(params: {
  tac: TAC;
  channel: VoiceChannel | SMSChannel;
  conversationId: ConversationId;
  message: string;
  session: ConversationSession;
  callerPhone: string;
  channelType: 'voice' | 'sms';
}): Promise<void> {
  const { tac, channel, conversationId, message, session, callerPhone, channelType } = params;
  const convId = conversationId as unknown as string;

  // Broadcast member message to UI (skip for console-mode — /chat/send already broadcast it as 'chat')
  if (!consoleModeConversations.has(convId)) {
    chatMessage('member', message, channelType);
  }

  // Fire memory retrieval non-blocking — first response uses whatever is cached already.
  // Memory only matters post-verification, so the slight staleness on turn 1 is fine.
  if (!cachedMemory.has(convId)) {
    tac.retrieveMemory(session, message)
      .then((mem) => { if (mem) cachedMemory.set(convId, mem); })
      .catch(() => { /* memory is optional */ });
  }

  const isFirstMessage = !conversationHistory.has(convId);
  if (isFirstMessage && channelType === 'voice') {
    // OTP already fired from /webhooks/voice-inbound before WebSocket connected.
    // Pre-seed the full tool exchange so the LLM treats OTP as already sent
    // and skips the send_verification round trip on the first user message.
    const sendToolCallId = `call_preseed_${convId.slice(-8)}`;
    conversationHistory.set(convId, [
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: sendToolCallId,
          type: 'function',
          function: { name: 'send_verification', arguments: JSON.stringify({ phone_number: callerPhone }) },
        }],
      } as OpenAI.Chat.ChatCompletionAssistantMessageParam,
      {
        role: 'tool',
        tool_call_id: sendToolCallId,
        content: JSON.stringify({ success: true }),
      } as OpenAI.Chat.ChatCompletionToolMessageParam,
      {
        role: 'assistant',
        content: "Welcome to Owl AI Bank. To protect your account, I need to verify your identity. I've sent a 6-digit code to your phone — please say the code when you're ready.",
      },
    ]);
  } else if (!conversationHistory.has(convId)) {
    conversationHistory.set(convId, []);
  }

  const history = conversationHistory.get(convId)!;
  history.push({ role: 'user', content: message });

  const isVerified = verifiedSessions.has(convId);
  const memory = isVerified || channelType === 'sms' ? cachedMemory.get(convId) : undefined;
  const systemPrompt = buildSystemPrompt(memory, callerPhone, channelType);
  const tools = channelType === 'voice' ? getVoiceTools() : getSmsTools();

  // Pre-verification responses are tightly constrained (1 sentence); reduce budget
  // to lower time-to-first-token. Post-verification allows fuller responses.
  const isVerifiedNow = verifiedSessions.has(convId);
  const maxTokens = (channelType === 'voice' && !isVerifiedNow) ? 60 : 150;

  let response = await openai.chat.completions.create({
    model: 'gpt-4o-mini',
    max_tokens: maxTokens,
    messages: [{ role: 'system', content: systemPrompt }, ...history],
    ...(tools ? { tools } : {}),
  });

  while (response.choices[0].finish_reason === 'tool_calls') {
    const assistantMsg = response.choices[0].message;
    history.push(assistantMsg);
    const toolResults: OpenAI.Chat.ChatCompletionToolMessageParam[] = [];

    // Send a filler phrase before the first tool call so voice doesn't go silent
    if (channelType === 'voice' && !consoleModeConversations.has(convId) && assistantMsg.tool_calls?.length) {
      const firstTool = (assistantMsg.tool_calls[0] as { function: { name: string } }).function.name;
      try {
        await (channel as VoiceChannel).sendResponse(conversationId, pickFiller(firstTool));
      } catch (_) { /* non-fatal */ }
    }

    for (const toolCall of assistantMsg.tool_calls ?? []) {
      const fn = (toolCall as { function: { name: string; arguments: string } }).function;
      const args = JSON.parse(fn.arguments) as Record<string, string>;
      let result: string;

      if (fn.name === 'send_verification') {
        result = await sendVerification(args.phone_number);
      } else if (fn.name === 'check_verification') {
        result = await checkVerification(args.phone_number, args.code);
        if ((JSON.parse(result) as { success: boolean }).success) {
          verifiedSessions.add(convId);
          logEvent('TAC: Verify passed', `convId=${convId}`);
        }
      } else if (fn.name === 'recall_memory') {
        if (!verifiedSessions.has(convId)) {
          result = JSON.stringify({ error: 'Cannot recall memory before verification' });
        } else {
          try {
            const mem = await tac.retrieveMemory(session, 'loan outreach voicemail history');
            if (mem) cachedMemory.set(convId, mem);
            logEvent('TAC: Memory recalled', `observations=${mem?.observations?.length ?? 0}`);
            result = JSON.stringify({
              observations: mem?.observations?.map((o) => o.content) ?? [],
              summaries: mem?.summaries?.map((s) => s.content) ?? [],
            });
          } catch (err) {
            result = JSON.stringify({ error: String(err) });
          }
        }
      } else if (fn.name === 'search_knowledge') {
        result = await searchKnowledge(args.query);
      } else {
        result = JSON.stringify({ error: `Unknown tool: ${fn.name}` });
      }

      toolResults.push({ role: 'tool', tool_call_id: toolCall.id, content: result });
    }

    history.push(...toolResults);

    const updatedMemory = (verifiedSessions.has(convId) || channelType === 'sms')
      ? cachedMemory.get(convId) : undefined;

    response = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      max_tokens: 150,
      messages: [{ role: 'system', content: buildSystemPrompt(updatedMemory, callerPhone, channelType) }, ...history],
      ...(tools ? { tools } : {}),
    });
  }

  if (channelType === 'voice' && !consoleModeConversations.has(convId)) {
    // Stream the final response — one call, tokens flow to TTS as they arrive.
    // history does NOT include the last non-streaming response, so the stream
    // generates fresh text. Accumulated text is used for both history and UI
    // display so phone audio and transcript always match.
    const voiceChannel = channel as VoiceChannel;
    const streamingResponse = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      max_tokens: 150,
      stream: true,
      messages: [{ role: 'system', content: buildSystemPrompt(cachedMemory.get(convId), callerPhone, channelType) }, ...history],
    });
    let accumulated = '';
    const tokenStream = (async function* () {
      for await (const chunk of streamingResponse) {
        const token = chunk.choices[0]?.delta?.content;
        if (token) { accumulated += token; yield token; }
      }
    })();
    await voiceChannel.sendStreamingResponse(conversationId, tokenStream);
    if (!accumulated) return;
    history.push({ role: 'assistant', content: accumulated });
    if (history.length > 40) conversationHistory.set(convId, history.slice(-40));
    logEvent('TAC: agent responded (streamed)', accumulated.slice(0, 80));
    chatMessage('agent', accumulated, channelType);
    return;
  }

  const assistantMsg = response.choices[0].message;
  history.push(assistantMsg);
  if (history.length > 40) conversationHistory.set(convId, history.slice(-40));

  const text = assistantMsg.content ?? '';
  if (!text) return;

  logEvent('TAC: agent responded', text.slice(0, 80));
  if (consoleModeConversations.has(convId)) {
    // Console mode: broadcast to UI first, then best-effort Orchestrator write
    chatMessage('agent', text, 'chat');
    createChatCommunication(convId, 'owl-ai-agent', text)
      .catch((err: unknown) => logEvent('Orchestrator: agent CHAT comm failed', String(err)));
  } else {
    await channel.sendResponse(conversationId, text);
    chatMessage('agent', text, channelType);
  }
}

const DEFAULT_VOICEMAIL_FALLBACK =
  'Hi, this is Owl AI Bank calling regarding your account. Please call us back at your earliest convenience. Thank you.';

export async function generateVoicemail(profile: import('./memory.js').MemoryProfile): Promise<string> {
  const { traits, observations, summaries } = profile;

  const contextLines: string[] = [];
  if (traits.givenName) contextLines.push(`Customer name: ${traits.givenName}`);
  if (traits.loanId) contextLines.push(`Loan ID: ${traits.loanId}`);
  if (traits.outreachStage) contextLines.push(`Outreach stage: ${traits.outreachStage}`);

  const relevantObs = observations.slice(0, 5);
  if (relevantObs.length > 0) {
    contextLines.push(`\nRecent interactions:\n${relevantObs.map((o) => `- ${o}`).join('\n')}`);
  }
  const relevantSums = summaries.slice(0, 3);
  if (relevantSums.length > 0) {
    contextLines.push(`\nConversation summaries:\n${relevantSums.map((s) => `- ${s}`).join('\n')}`);
  }

  try {
    const response = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      max_tokens: 100,
      messages: [
        {
          role: 'system',
          content:
            'You write brief, warm voicemail scripts for Owl AI Bank agents. ' +
            '2-3 sentences. Reference prior contact naturally if present. ' +
            'Do not read out account numbers or sensitive data. Do not use placeholders. ' +
            'Speak in first person as the bank.',
        },
        {
          role: 'user',
          content: `Write a voicemail for this outbound call:\n\n${contextLines.join('\n')}`,
        },
      ],
    });

    return response.choices[0].message.content?.trim() || DEFAULT_VOICEMAIL_FALLBACK;
  } catch (err) {
    logEvent('TAC: generateVoicemail failed — using fallback', String(err));
    return DEFAULT_VOICEMAIL_FALLBACK;
  }
}

const TAC_PORT = parseInt(process.env.TAC_PORT || '3001', 10);

export async function registerTacServer(_fastify: FastifyInstance): Promise<void> {
  const tac = await TAC.create();
  const voiceChannel = new VoiceChannel(tac);
  const smsChannel = new SMSChannel(tac);
  tacSmsChannel = smsChannel;

  tac.registerChannel(voiceChannel);
  tac.registerChannel(smsChannel);

  tac.onMessageReady(async ({ conversationId, message, session, channel: channelType }) => {
    const convId = conversationId as unknown as string;

    const tacChannel = (channelType as string) === 'sms' ? smsChannel : voiceChannel;

    let callerPhone = callerPhones.get(convId) ?? session.authorInfo?.address ?? '';
    if (!callerPhones.has(convId) && callerPhone) {
      callerPhones.set(convId, callerPhone);
      logEvent(`TAC: ${channelType} conversation started`, `caller=${callerPhone}`);
    }

    try {
      await handleMessage({ tac, channel: tacChannel, conversationId, message, session, callerPhone, channelType: channelType as 'sms' | 'voice' });
    } catch (err) {
      console.error('[TAC] message handler error', err);
      logEvent('TAC: message handler error', String(err));
      if (!consoleModeConversations.has(convId)) {
        try {
          await tacChannel.sendResponse(conversationId, "I'm sorry, I had a brief issue. Could you repeat that?");
        } catch (_) { /* ignore */ }
      }
    }
  });

  tac.onConversationEnded(async ({ session }) => {
    const convId = session.conversationId as unknown as string;
    const phone = callerPhones.get(convId) ?? '';
    const wasVoice = session.channel === 'voice';

    conversationHistory.delete(convId);
    cachedMemory.delete(convId);
    verifiedSessions.delete(convId);
    callerPhones.delete(convId);
    consoleModeConversations.delete(convId);
    conversationProfiles.delete(convId);
    conversationClosed(convId);
    logEvent('TAC: conversation ended', `id=${convId}`);

    if (wasVoice) {
      const today = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      timelineUpdated({ date: today, summary: `Inbound call — ${phone}`, conversationId: convId });
    }
  });

  const server = new TACServer(tac, {
    voice: { host: '0.0.0.0', port: TAC_PORT },
    development: true,
    conversationRelayConfig: {
      // Use Twilio native STT/TTS — no external provider hops.
    },
    webhookPaths: { ws: '/tac', messaging: '/webhook' },
  });

  await server.start();
  logEvent('TAC: server started', `port=${TAC_PORT}`);
}
