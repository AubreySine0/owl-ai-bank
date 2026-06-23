// ABOUTME: SSE broadcast hub — pushes real-time events to all connected Agent Console browser clients.
// ABOUTME: Events: trait-update, log, transcript, timeline-update, chat-message.

import type { FastifyReply } from 'fastify';

const clients = new Set<FastifyReply>();

export function addSseClient(reply: FastifyReply): void {
  clients.add(reply);
  reply.raw.on('close', () => clients.delete(reply));
}

export function broadcast(event: string, data: Record<string, unknown>): void {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of clients) {
    client.raw.write(payload);
  }
}

export function logEvent(message: string, detail?: string, expandable?: string): void {
  broadcast('log', { message, detail, expandable, timestamp: new Date().toISOString() });
}

export function traitUpdated(traits: Record<string, unknown>): void {
  broadcast('trait-update', { traits, timestamp: new Date().toISOString() });
}

export function timelineUpdated(entry: { date: string; summary: string; conversationId?: string; voicemailText?: string }): void {
  broadcast('timeline-update', { entry, timestamp: new Date().toISOString() });
}

export function chatMessage(speaker: 'member' | 'agent', text: string, channel: 'sms' | 'chat' | 'voice' = 'sms'): void {
  broadcast('chat-message', { speaker, text, channel, timestamp: new Date().toISOString() });
}

export function conversationClosed(conversationId: string): void {
  broadcast('conversation-closed', { conversationId, timestamp: new Date().toISOString() });
}
