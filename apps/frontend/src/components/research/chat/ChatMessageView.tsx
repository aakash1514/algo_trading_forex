'use client';

import type { ResearchReport as Report } from '../../../types/api.types';
import type { ChatMessage, ChatProgress, StoppedReport } from '../../../types/research-chat.types';
import { ResearchReport } from '../ResearchReport';
import { ToolCallLog } from '../ToolCallLog';

// One message of a chat. Everything is rendered as React text nodes (no HTML, no markdown), and an assistant
// answer goes through ResearchReport, which shows could_not_verify as a fixed warning only.

const panel = 'bg-terminal-surface border border-terminal-border rounded-lg overflow-hidden';

export function stepText(step: ChatProgress | undefined): string {
  if (!step || step.step === 'model') return 'Thinking…';
  if (step.step === 'tool') return `Looking up the data (${step.tool})…`;
  return step.attempt > 1 ? 'Checking every number again…' : 'Checking every number against the data…';
}

export function UserBubble({ text }: { text: string }) {
  return (
    <div className="flex justify-end" data-testid="chat-user-message">
      <p className="max-w-[80%] rounded-lg bg-accent-blue/15 border border-accent-blue/30 px-3 py-2 text-[13px] text-[#e2e4e9] whitespace-pre-wrap break-words">
        {text}
      </p>
    </div>
  );
}

function StoppedAnswer({ text, report }: { text: string; report: StoppedReport | null }) {
  return (
    <section className={panel} data-testid="chat-answer-stopped">
      <p className="px-4 py-3 text-[12px] text-yellow-300 bg-yellow-400/10" role="status">
        <span className="font-medium uppercase tracking-wider">Stopped.</span>{' '}
        {text ? 'The answer was stopped; the part below was already verified.' : 'The answer was stopped before a verified answer was ready.'}
      </p>
      {text && <p className="px-4 py-3 text-[13px] text-[#e2e4e9] whitespace-pre-wrap">{text}</p>}
      {report && <ToolCallLog calls={report.tool_calls} />}
    </section>
  );
}

export function AssistantMessage({ message, polling }: { message: ChatMessage; polling?: boolean }) {
  if (message.status === 'streaming') {
    return (
      <p className="text-[12px] text-terminal-muted" role="status" data-testid="chat-answer-in-progress">
        An answer is still running for this question{polling ? ' (in another tab or device)' : ''}…
      </p>
    );
  }
  if (message.status === 'stopped') {
    const report = message.report && message.report.type === 'stopped' ? message.report : null;
    return <StoppedAnswer text={message.content} report={report} />;
  }
  if (message.status === 'error' || !message.report || message.report.type === 'stopped') {
    return (
      <p className="rounded-lg border border-accent-red/40 bg-accent-red/10 px-4 py-3 text-[12px] text-accent-red" role="alert"
        data-testid="chat-answer-error">
        The research agent failed to answer this question. Try asking again.
      </p>
    );
  }
  return <ResearchReport report={message.report as Report} />;
}

// The answer being streamed in this tab: live progress, then the verified text as it arrives
export function LiveAnswerView({ steps, text, stopping }: { steps: ChatProgress[]; text: string; stopping?: boolean }) {
  return (
    <section className={panel} data-testid="chat-live-answer" aria-live="polite">
      <p className="px-4 py-2.5 text-[11px] text-terminal-muted border-b border-terminal-border" role="status">
        {stopping ? 'Stopping…' : text ? 'Verified. Writing the answer…' : stepText(steps.at(-1))}
      </p>
      {text && <p className="px-4 py-3 text-[13px] text-[#e2e4e9] whitespace-pre-wrap">{text}</p>}
    </section>
  );
}
