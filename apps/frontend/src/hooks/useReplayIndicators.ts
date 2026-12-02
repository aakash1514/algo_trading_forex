'use client';

import { useCallback, useState } from 'react';
import { skipToken } from '@reduxjs/toolkit/query';
import { validateIndicatorsRequest, type IndicatorConfig } from '@forexedge/common/replay-indicators';
import { replayErrorMessage } from '../lib/replay';
import { useGetReplayIndicatorsQuery, useSaveReplayIndicatorsMutation } from '../store/api/replay.api';

// One empty list for every render without data: a new [] each time would look like a new
// list to the chart's effect, which redraws and re-renders (an endless loop)
const NONE: IndicatorConfig[] = [];

export interface ReplayIndicators {
  indicators: IndicatorConfig[];
  loaded: boolean;
  saving: boolean;
  problem: string | null;
  // Saves the whole list; true when the server took it
  save: (next: IndicatorConfig[]) => Promise<boolean>;
}

// The indicators saved for the session on screen. Where this state lives: on the server
// (replay_session_indicators), with the page's copy in RTK Query's cache, keyed by session
// id, so opening a session (or reloading the page) loads its list, and a save puts the
// server's answer (with its new version) back in that cache. Nothing else keeps a copy.
// Each save is checked with the same rules the server uses before it goes out; one save at
// a time (the next one needs the version the previous one returned). A 409 means another
// tab saved first: the list is reloaded and the user is told.
export function useReplayIndicators(sessionId: string | null): ReplayIndicators {
  const { data, refetch } = useGetReplayIndicatorsQuery(sessionId ?? skipToken);
  const [saveMutation, { isLoading: saving }] = useSaveReplayIndicatorsMutation();
  const [problem, setProblem] = useState<string | null>(null);

  const save = useCallback(async (next: IndicatorConfig[]) => {
    if (!sessionId || !data || saving) return false;
    const checked = validateIndicatorsRequest({ version: data.version, indicators: next });
    if (!checked.ok) {
      setProblem(checked.errors.join('; '));
      return false;
    }
    const result = await saveMutation({ sessionId, body: checked.value });
    if ('error' in result) {
      const status = (result.error as { status?: unknown }).status;
      setProblem(replayErrorMessage(result.error));
      if (status === 409) void refetch();
      return false;
    }
    setProblem(null);
    return true;
  }, [sessionId, data, saving, saveMutation, refetch]);

  return { indicators: data?.indicators ?? NONE, loaded: data !== undefined, saving, problem, save };
}
