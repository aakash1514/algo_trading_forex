import type { ResearchReport, ResearchToolCall, ResearchDataRange } from './api.types';

// The research chat history (research-agent chat_api.py / chat_stream.py). Every string is shown as plain text.

export interface ChatConversation {
  id: string;
  title: string;
  sectionId: string | null;
  pinned: boolean;
  archived: boolean;
  createdAt: string;
  updatedAt: string; // the time of the last question: orders the list
}

export type ChatMessageStatus = 'streaming' | 'complete' | 'stopped' | 'error';

// What a stopped answer keeps besides its verified text: the tool calls made before Stop
export interface StoppedReport {
  type: 'stopped';
  tool_calls: ResearchToolCall[];
  data_ranges: ResearchDataRange[];
  disclaimer: string;
}

export interface ChatMessage {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  status: ChatMessageStatus;
  report: ResearchReport | StoppedReport | null;
  createdAt: string;
}

export interface ChatSection {
  id: string;
  name: string;
  createdAt: string;
}

export interface ChatPage {
  items: ChatConversation[];
  nextCursor: string | null;
}

export interface ChatWithMessages {
  conversation: ChatConversation;
  messages: ChatMessage[];
  nextBefore: string | null;
}

export interface ChatSearchHit {
  conversation: ChatConversation;
  snippet: string;
  matchedIn: 'title' | 'message';
  messageId: string | null;
}

export interface ChatSearchPage {
  items: ChatSearchHit[];
  nextCursor: string | null;
}

export type ChatListView = 'recent' | 'pinned' | 'archived' | 'section';

// Server-Sent Events of POST /chats and /chats/:id/messages
export type ChatProgress = { step: 'model' } | { step: 'tool'; tool: string } | { step: 'verify'; attempt: number };

export type ChatStreamEvent =
  | { event: 'start'; data: { conversation: ChatConversation; userMessage: ChatMessage; assistantMessage: ChatMessage } }
  | { event: 'progress'; data: ChatProgress }
  | { event: 'delta'; data: { text: string } }
  | { event: 'done'; data: { message: ChatMessage } };
