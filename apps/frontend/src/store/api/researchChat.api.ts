import { baseApi } from './base.api';
import { API_BASE } from '../../lib/constants';
import type {
  ChatConversation,
  ChatListView,
  ChatMessage,
  ChatPage,
  ChatSearchPage,
  ChatSection,
  ChatWithMessages,
} from '../../types/research-chat.types';

// The research chat history's REST routes (research-agent chat_api.py). The streamed question itself is not
// here: RTK Query waits for a whole response, so useResearchStream reads that stream with fetch.
//
// Lists are RTK Query "infinite queries": each Load more fetches the next page with the cursor the last page
// returned, and when a rename, pin, move or delete invalidates the list, every loaded page is fetched again,
// so the sidebar never shows a stale title.
const BASE = `${API_BASE.RESEARCH}/research`;

export interface ChatListArg {
  view: ChatListView;
  section?: string; // a section id or 'none', with view 'section'
}

export interface ChatChanges {
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  sectionId?: string | null;
}

export const researchChatApi = baseApi.injectEndpoints({
  endpoints: (build) => ({
    listChats: build.infiniteQuery<ChatPage, ChatListArg, string | null>({
      infiniteQueryOptions: {
        initialPageParam: null,
        getNextPageParam: (last) => last.nextCursor ?? undefined,
      },
      query: ({ queryArg, pageParam }) => ({
        url: `${BASE}/chats`,
        params: {
          view: queryArg.view,
          ...(queryArg.section ? { section: queryArg.section } : {}),
          ...(pageParam ? { cursor: pageParam } : {}),
        },
      }),
      providesTags: ['ResearchChats'],
    }),
    getChat: build.query<ChatWithMessages, string>({
      query: (id) => `${BASE}/chats/${encodeURIComponent(id)}`,
      providesTags: (_r, _e, id) => [{ type: 'ResearchChat', id }],
    }),
    olderMessages: build.query<{ messages: ChatMessage[]; nextBefore: string | null }, { id: string; before: string }>({
      query: ({ id, before }) => ({ url: `${BASE}/chats/${encodeURIComponent(id)}/messages`, params: { before } }),
    }),
    patchChat: build.mutation<ChatConversation, { id: string; changes: ChatChanges }>({
      query: ({ id, changes }) => ({ url: `${BASE}/chats/${encodeURIComponent(id)}`, method: 'PATCH', body: changes }),
      invalidatesTags: (_r, _e, { id }) => ['ResearchChats', { type: 'ResearchChat', id }],
    }),
    deleteChat: build.mutation<void, string>({
      query: (id) => ({ url: `${BASE}/chats/${encodeURIComponent(id)}`, method: 'DELETE' }),
      invalidatesTags: ['ResearchChats'],
    }),
    listSections: build.query<{ items: ChatSection[] }, void>({
      query: () => `${BASE}/sections`,
      providesTags: ['ResearchSections'],
    }),
    createSection: build.mutation<ChatSection, string>({
      query: (name) => ({ url: `${BASE}/sections`, method: 'POST', body: { name } }),
      invalidatesTags: ['ResearchSections'],
    }),
    renameSection: build.mutation<ChatSection, { id: string; name: string }>({
      query: ({ id, name }) => ({ url: `${BASE}/sections/${encodeURIComponent(id)}`, method: 'PATCH', body: { name } }),
      invalidatesTags: ['ResearchSections'],
    }),
    deleteSection: build.mutation<void, string>({
      query: (id) => ({ url: `${BASE}/sections/${encodeURIComponent(id)}`, method: 'DELETE' }),
      // its chats move to No section
      invalidatesTags: ['ResearchSections', 'ResearchChats', 'ResearchChat'],
    }),
    searchChats: build.infiniteQuery<ChatSearchPage, string, string | null>({
      infiniteQueryOptions: {
        initialPageParam: null,
        getNextPageParam: (last) => last.nextCursor ?? undefined,
      },
      query: ({ queryArg, pageParam }) => ({
        url: `${BASE}/search`,
        params: { q: queryArg, ...(pageParam ? { cursor: pageParam } : {}) },
      }),
      providesTags: ['ResearchChats'],
    }),
  }),
});

export const {
  useListChatsInfiniteQuery,
  useGetChatQuery,
  useLazyOlderMessagesQuery,
  usePatchChatMutation,
  useDeleteChatMutation,
  useListSectionsQuery,
  useCreateSectionMutation,
  useRenameSectionMutation,
  useDeleteSectionMutation,
  useSearchChatsInfiniteQuery,
} = researchChatApi;
