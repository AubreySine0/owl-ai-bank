// ABOUTME: Owl AI Bank demo server — Fastify entry point with all routes.
// ABOUTME: Serves Agent Console UI, cron endpoints, webhooks, SSE, and TAC WebSocket proxy.

import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { WebSocket } from 'ws';
import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { readFileSync } from 'fs';
import { join } from 'path';
import twilio from 'twilio';
import { addSseClient, logEvent, traitUpdated, timelineUpdated, chatMessage, conversationClosed } from './sse.js';
import { lookupProfileByPhone, recallProfile, updateTrait } from './memory.js';
import { closeConversation, writeSummary, writeObservation, listCommunications, addChatParticipants, createChatCommunication } from './conversations.js';
import { registerTacServer, tacSmsChannel, markConsoleMode, isConsoleMode, sendVerification, generateVoicemail } from './tac.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: resolve(__dirname, '../../../.env'), override: true });

const PORT = parseInt(process.env.OWL_PORT || '8085', 10);
const twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);

const state = {
  aubreyPhone: process.env.AUBREY_PHONE || '',
  profileId: null as string | null,
  activeChatConvSid: null as string | null,
  activeVoiceConvSid: null as string | null,
  activeCallSid: null as string | null,
  chatUpgraded: false,
  lastVoicemailText: '',
};

async function main() {
  // Register TAC first so tacSmsChannel is populated before routes use it
  await registerTacServer(null as never);

  const fastify = Fastify({ logger: true });
  await fastify.register(websocket);

  // Match 'application/x-www-form-urlencoded' with or without charset suffix
  fastify.addContentTypeParser(/^application\/x-www-form-urlencoded/, { parseAs: 'string' }, (_req, body, done) => {
    const parsed = Object.fromEntries(new URLSearchParams(body as string));
    done(null, parsed);
  });

  // ── Static UI ──────────────────────────────────────────────────────────────
  fastify.get('/', async (_req, reply) => {
    const html = readFileSync(join(__dirname, '../public/index.html'), 'utf-8');
    reply.type('text/html').send(html);
  });

  fastify.get('/chat', async (_req, reply) => {
    reply.redirect('/');
  });

  // ── SSE ────────────────────────────────────────────────────────────────────
  fastify.get('/events', async (req, reply) => {
    reply.raw.setHeader('Content-Type', 'text/event-stream');
    reply.raw.setHeader('Cache-Control', 'no-cache');
    reply.raw.setHeader('Connection', 'keep-alive');
    reply.raw.flushHeaders();
    addSseClient(reply);

    if (state.profileId) {
      const profile = await recallProfile(state.profileId);
      traitUpdated(profile.traits);
    }

    const ping = setInterval(() => reply.raw.write(': ping\n\n'), 30000);
    req.socket.on('close', () => clearInterval(ping));

    await new Promise(() => {});
  });

  // ── Communications thread API ──────────────────────────────────────────────
  fastify.get('/api/communications/:conversationId', async (req, reply) => {
    const { conversationId } = req.params as { conversationId: string };
    try {
      const comms = await listCommunications(conversationId);
      return reply.send(comms);
    } catch (err) {
      return reply.code(500).send({ error: String(err) });
    }
  });

  // ── Button 1: SMS Outreach ─────────────────────────────────────────────────
  fastify.post('/cron/sms', async (_req, reply) => {
    logEvent('Cron: SMS Outreach triggered');

    const profileId = await lookupProfileByPhone(state.aubreyPhone);
    if (!profileId) {
      logEvent('ERROR: Aubrey profile not found — run npm run seed first');
      return reply.code(404).send({ error: 'Profile not found' });
    }
    state.profileId = profileId;
    const profile = await recallProfile(profileId);
    logEvent('Memory: profile fetched', `profileId=${profileId}`);

    if (profile.traits.isOptedIn !== 'true') {
      logEvent('SMS blocked: isOptedIn is false');
      return reply.code(403).send({ error: 'Member not opted in' });
    }

    if (!tacSmsChannel) {
      return reply.code(503).send({ error: 'SMS channel not ready' });
    }

    const smsText = `Hi ${profile.traits.givenName}, your loan ${profile.traits.loanId} needs attention. Reply here and an agent will assist you.`;

    // TAC initiates the Orchestrator conversation AND sends the SMS in one call
    const result = await tacSmsChannel.initiateOutboundConversation({
      to: state.aubreyPhone,
      message: smsText,
    });

    const conversationId = (result as { conversationId?: string }).conversationId ?? '';
    state.activeChatConvSid = conversationId || null;
    state.chatUpgraded = false;

    logEvent('Orchestrator: SMS conversation created', `id=${conversationId}`);
    chatMessage('agent', smsText, 'sms');

    await updateTrait(profileId, 'outreachStage', 'smsSent');
    logEvent('Memory: trait updated', 'outreachStage=smsSent');

    const updated = await recallProfile(profileId);
    traitUpdated(updated.traits);

    return { success: true, conversationId };
  });

  // ── Button 2: Close Chat ───────────────────────────────────────────────────
  fastify.post('/cron/close-chat', async (_req, reply) => {
    logEvent('Close Chat triggered');

    if (!state.profileId || !state.activeChatConvSid) {
      logEvent('ERROR: No active chat conversation');
      return reply.code(400).send({ error: 'No active chat conversation' });
    }

    const conversationId = state.activeChatConvSid;
    logEvent('Orchestrator: closing conversation', `id=${conversationId}`);
    await closeConversation(conversationId);
    logEvent('Orchestrator: conversation closed');

    conversationClosed(conversationId);
    state.activeChatConvSid = null;

    const today = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const summaryText = `${today}: SMS outreach regarding delinquent loan. Member received message but did not confirm resolution.`;

    try {
      await writeSummary(state.profileId, conversationId, summaryText);
      logEvent('Memory: summary written');
    } catch (err) {
      logEvent('Memory: summary write failed', String(err));
    }

    timelineUpdated({ date: today, summary: 'SMS Outreach — no resolution', conversationId });

    return { success: true, conversationId };
  });

  // ── Chat Send (console input → TAC SMS webhook → Orchestrator thread) ───────
  // Posting to TAC's webhook lets TAC own Communication creation + LLM response + sendResponse.
  // TAC creates both the member Communication and the agent reply in the Orchestrator thread,
  // and sends SMS to Aubrey's phone — all in one flow.
  fastify.post('/chat/send', async (req, reply) => {
    const body = req.body as { message?: string };
    const text = body.message?.trim();
    if (!text) return reply.code(400).send({ error: 'No message' });
    if (!state.activeChatConvSid) return reply.code(400).send({ error: 'No active conversation — run SMS Outreach first' });

    logEvent('Chat: member message', text.slice(0, 60));

    const convId = state.activeChatConvSid;

    // Mark console-mode FIRST — before any awaits — so the Orchestrator webhook that
    // arrives after our Communication write doesn't get forwarded to TAC and cause a
    // duplicate SMS reply. The webhook can arrive before addChatParticipants resolves.
    markConsoleMode(convId, state.profileId ?? undefined);

    if (!state.chatUpgraded) {
      try {
        await addChatParticipants(convId, state.profileId ?? '');
        state.chatUpgraded = true;
        logEvent('Orchestrator: CHAT participants added');
      } catch (err) {
        logEvent('Orchestrator: add CHAT participants failed', String(err));
      }
    }

    createChatCommunication(convId, state.profileId ?? '', text)
      .then(() => logEvent('Orchestrator: member CHAT communication written'))
      .catch((err: unknown) => logEvent('Orchestrator: member CHAT comm failed', String(err)));

    // Broadcast to console transcript immediately
    chatMessage('member', text, 'chat');

    if (tacSmsChannel) {
      const payload = {
        eventType: 'COMMUNICATION_CREATED',
        data: {
          conversationId: convId,
          id: `sim_${Date.now()}`,
          content: { text },
          author: {
            address: state.aubreyPhone,
            channel: 'SMS',
            participantId: '',
          },
          profileId: state.profileId ?? '',
        },
      };
      tacSmsChannel.processWebhook(payload).catch((err: unknown) => {
        logEvent('Chat: processWebhook error', String(err));
      });
    }

    return { ok: true };
  });

  // ── Button 3: Voice Escalation ─────────────────────────────────────────────
  fastify.post('/cron/voice', async (_req, reply) => {
    logEvent('Cron: Voice Escalation triggered');

    if (!state.profileId) {
      logEvent('ERROR: No active profile — run SMS Outreach first');
      return reply.code(400).send({ error: 'No active profile' });
    }

    const ngrokDomain = process.env.NGROK_DOMAIN_TAC;
    const baseUrl = ngrokDomain ? `https://${ngrokDomain}` : `http://localhost:${PORT}`;

    const profile = await recallProfile(state.profileId);
    logEvent('Voice: generating voicemail with LLM');
    const voicemailText = await generateVoicemail(profile);
    state.lastVoicemailText = voicemailText;
    logEvent('Voice: voicemail prepared', voicemailText.slice(0, 80));

    const call = await twilioClient.calls.create({
      from: process.env.TWILIO_PHONE_NUMBER!,
      to: state.aubreyPhone,
      machineDetection: 'DetectMessageEnd',
      asyncAmd: 'true',
      asyncAmdStatusCallback: `${baseUrl}/webhooks/amd`,
      asyncAmdStatusCallbackMethod: 'POST',
      twiml: '<Response><Pause length="60"/></Response>',
      statusCallback: `${baseUrl}/webhooks/voice-status`,
      statusCallbackMethod: 'POST',
      statusCallbackEvent: ['completed'],
    });

    state.activeCallSid = call.sid;
    logEvent('Voice: outbound call initiated', `sid=${call.sid}`);

    return { success: true, callSid: call.sid };
  });

  // ── AMD Callback ───────────────────────────────────────────────────────────
  fastify.post('/webhooks/amd', async (req, reply) => {
    const body = (req.body || {}) as Record<string, string>;
    logEvent('AMD raw body', `content-type=${req.headers['content-type']} body=${JSON.stringify(body)}`);

    const answeredBy = body.AnsweredBy || '';
    const callSid = body.CallSid || '';
    logEvent('AMD result', `AnsweredBy=${answeredBy} sid=${callSid}`);

    const isMachineEnd = ['machine_end_beep', 'machine_end_silence', 'machine_end_other'].includes(answeredBy);
    const isMachineStart = answeredBy === 'machine_start';

    if (isMachineEnd) {
      // Greeting finished and beep detected — safe to leave voicemail now.
      // 1s pause ensures recording has started before speech begins.
      logEvent('AMD: voicemail detected — playing pre-generated message');
      const voicemailText = state.lastVoicemailText;
      const escapedText = voicemailText
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
      logEvent('AMD: injecting TwiML', `callSid=${callSid} text="${escapedText.slice(0, 60)}"`);

      try {
        await twilioClient.calls(callSid).update({
          twiml: `<Response><Pause length="1"/><Say voice="Google.en-US-Neural2-F">${escapedText}</Say><Hangup/></Response>`,
        });
        logEvent('AMD: TwiML injected successfully');
        chatMessage('agent', voicemailText, 'voice');
      } catch (err) {
        logEvent('AMD: calls.update() failed', String(err));
      }
    } else if (isMachineStart) {
      // Machine still playing its greeting — wait for the machine_end_* callback.
      logEvent('AMD: machine_start — waiting for beep');
    } else if (answeredBy) {
      logEvent('AMD: human answered — hanging up (demo uses voicemail path)');
      try {
        await twilioClient.calls(callSid).update({
          twiml: '<Response><Hangup/></Response>',
        });
      } catch (err) {
        logEvent('AMD: hangup calls.update() failed', String(err));
      }
    } else {
      logEvent('AMD: empty AnsweredBy — body parse may have failed, no action taken');
    }

    reply.type('text/xml').send('<Response/>');
  });

  // ── Voice Status Callback ──────────────────────────────────────────────────
  fastify.post('/webhooks/voice-status', async (req, _reply) => {
    const body = req.body as Record<string, string>;
    const callStatus = body.CallStatus || '';
    const callSid = body.CallSid || '';
    logEvent('Voice: call status', `${callStatus} sid=${callSid}`);

    if (callStatus === 'completed' && state.profileId) {
      const today = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      const summaryText = `${today}: Outbound call — voicemail left regarding loan. Member asked to call back.`;

      await writeObservation(state.profileId, summaryText, 'voice-escalation-cron');
      logEvent('Memory: voicemail observation written');

      await updateTrait(state.profileId, 'outreachStage', 'voicemailLeft');
      logEvent('Memory: trait updated', 'outreachStage=voicemailLeft');

      const updated = await recallProfile(state.profileId);
      traitUpdated(updated.traits);

      const voicemailText = state.lastVoicemailText;
      if (state.activeVoiceConvSid) {
        const convId = state.activeVoiceConvSid;
        await closeConversation(convId);
        conversationClosed(convId);
        timelineUpdated({ date: today, summary: 'Voicemail left — loan outreach', conversationId: convId, voicemailText });
        state.activeVoiceConvSid = null;
      } else {
        timelineUpdated({ date: today, summary: 'Voicemail left — loan outreach', voicemailText });
      }

      state.activeCallSid = null;
    }

    return { ok: true };
  });

  // ── Inbound SMS → process via TAC in-process ──────────────────────────────
  // Calls processWebhook() directly instead of forwarding over HTTP to avoid
  // TAC's signature validation rejecting localhost-to-localhost requests.
  fastify.post('/webhooks/sms-inbound', async (req, reply) => {
    const body = req.body as { data?: { conversationId?: string } };
    const convId = body?.data?.conversationId ?? '';

    if (convId && isConsoleMode(convId)) {
      return reply.type('application/json').send('{}');
    }

    if (tacSmsChannel) {
      try {
        await tacSmsChannel.processWebhook(body);
      } catch (err) {
        logEvent('SMS: processWebhook failed', String(err));
      }
    }

    reply.type('application/json').send('{}');
  });

  // ── TAC WebSocket proxy — forwards /tac on 8085 to TAC server on 3001 ──────
  fastify.get('/tac', { websocket: true }, (socket, _req) => {
    const tacPort = process.env.TAC_PORT || '3001';
    const upstream = new WebSocket(`ws://localhost:${tacPort}/tac`, { headers: _req.headers as Record<string, string> });
    const pending: Array<{ data: Buffer; isBinary: boolean }> = [];

    const forwardFrame = (ws: WebSocket, data: unknown, isBinary: boolean) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (isBinary) {
        ws.send(Buffer.isBuffer(data) ? data : Buffer.from(data as string));
      } else {
        ws.send(Buffer.isBuffer(data) ? data.toString('utf8') : String(data));
      }
    };

    socket.on('message', (data, isBinary) => {
      if (upstream.readyState === WebSocket.OPEN) {
        forwardFrame(upstream, data, isBinary);
      } else {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as unknown as string);
        pending.push({ data: buf, isBinary });
      }
    });

    upstream.on('open', () => {
      for (const { data, isBinary } of pending) forwardFrame(upstream, data, isBinary);
      pending.length = 0;
    });

    upstream.on('message', (data, isBinary) => {
      forwardFrame(socket as unknown as WebSocket, data, isBinary);
    });

    upstream.on('close', () => socket.close());
    socket.on('close', () => upstream.close());
    upstream.on('error', (err) => { console.error('[TAC proxy] upstream error', err.message); socket.close(); });
  });

  // ── Inbound Voice → TAC ConversationRelay ─────────────────────────────────
  // welcomeGreeting plays immediately from TwiML — no WebSocket round-trip latency.
  // OTP is fired here so it's in flight before the caller finishes hearing the greeting.
  fastify.post('/webhooks/voice-inbound', async (req, reply) => {
    const body = req.body as Record<string, string>;
    const callerPhone = body.From || '';
    const ngrokDomain = process.env.NGROK_DOMAIN_TAC;
    const tacPort = process.env.TAC_PORT || '3001';
    const wsUrl = ngrokDomain ? `wss://${ngrokDomain}/tac` : `ws://localhost:${tacPort}/tac`;
    logEvent('Voice: inbound call — connecting to TAC', wsUrl);

    // Fire OTP immediately — in flight while greeting plays, so code arrives before caller speaks
    if (callerPhone) {
      sendVerification(callerPhone).catch((err: unknown) => {
        logEvent('Voice: OTP send failed', String(err));
      });
    }

    const greeting = "Welcome to Owl AI Bank. To protect your account, I need to verify your identity. I've sent a 6-digit code to your phone — please say the code when you're ready.";
    reply.type('text/xml').send(`<Response>
  <Connect>
    <ConversationRelay url="${wsUrl}" welcomeGreeting="${greeting}" welcomeGreetingInterruptible="any"/>
  </Connect>
</Response>`);
  });

  await fastify.listen({ port: PORT, host: '0.0.0.0' });
  console.log(`Owl AI Bank server running on port ${PORT}`);
  console.log(`Console: http://localhost:${PORT}`);
}

main().catch((err) => { console.error(err); process.exit(1); });
