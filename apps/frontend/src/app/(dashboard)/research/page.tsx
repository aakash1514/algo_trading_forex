import { Metadata } from 'next';
import { ResearchChatClient } from '../../../components/research/chat/ResearchChatClient';

export const metadata: Metadata = { title: 'Research — ForexEdge' };

export default function ResearchPage() {
  return <ResearchChatClient />;
}
