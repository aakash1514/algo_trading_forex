'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { skipToken } from '@reduxjs/toolkit/query';
import { validateDrawingsRequest, type Drawing } from '@forexedge/common/replay-drawings';
import { useAppDispatch } from '../store';
import { replayApi, useGetReplayDrawingsQuery, useSaveReplayDrawingsMutation } from '../store/api/replay.api';
import { replayErrorMessage } from '../lib/replay';

// One empty list for every render without data (a new [] each time would look like a change)
const NONE: Drawing[] = [];

export interface ReplayDrawings {
  drawings: Drawing[];
  loaded: boolean;
  problem: string | null;
  // Shows the list at once and saves it (whole); the newest list always wins
  save: (next: Drawing[]) => void;
}

// The drawings saved for the session on screen. Where this state lives: on the server
// (replay_session_drawings), with the page's copy in RTK Query's cache keyed by session id,
// as for indicators.
//
// A save is optimistic: the cache shows the new list immediately, so a dragged line doesn't
// jump back while the request runs. One request is in flight at a time; edits made meanwhile
// are kept as one queued list (the newest), sent next with the version the previous save
// returned. A 409 (another tab saved first) drops the local edits, reloads the server's list
// and says why; any other error reloads the server's list too.
export function useReplayDrawings(sessionId: string | null): ReplayDrawings {
  const dispatch = useAppDispatch();
  const { data, refetch } = useGetReplayDrawingsQuery(sessionId ?? skipToken);
  const [saveMutation] = useSaveReplayDrawingsMutation();
  const [problem, setProblem] = useState<string | null>(null);
  const inFlight = useRef(false);
  const queued = useRef<Drawing[] | null>(null);
  // the version the next request edits from (the cache's, kept here between requests)
  const version = useRef<number | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  // a new session, or a reload of this one: start from the server's version
  useEffect(() => {
    if (data && !inFlight.current) version.current = data.version;
  }, [data]);
  useEffect(() => {
    queued.current = null;
    setProblem(null);
  }, [sessionId]);

  const send = useCallback(async (list: Drawing[]) => {
    if (!sessionId || version.current === null) return;
    const checked = validateDrawingsRequest({ version: version.current, drawings: list });
    if (!checked.ok) {
      setProblem(checked.errors.join('; '));
      void refetch();
      return;
    }
    inFlight.current = true;
    const result = await saveMutation({ sessionId, body: checked.value });
    inFlight.current = false;
    if (!alive.current) return;
    if ('error' in result) {
      queued.current = null;
      setProblem(replayErrorMessage(result.error));
      void refetch();
      return;
    }
    setProblem(null);
    version.current = result.data.version;
    const next = queued.current;
    queued.current = null;
    if (next) {
      dispatch(replayApi.util.updateQueryData('getReplayDrawings', sessionId, (d) => { d.version = result.data.version; }));
      void send(next);
    } else {
      // the server saved exactly this list (the same validator normalised it on both sides);
      // only its version is new
      dispatch(replayApi.util.upsertQueryData('getReplayDrawings', sessionId,
        { version: result.data.version, drawings: checked.value.drawings }));
    }
  }, [sessionId, saveMutation, refetch, dispatch]);

  const save = useCallback((next: Drawing[]) => {
    if (!sessionId || !data) return;
    dispatch(replayApi.util.updateQueryData('getReplayDrawings', sessionId, (d) => { d.drawings = next; }));
    if (inFlight.current) queued.current = next;
    else void send(next);
  }, [sessionId, data, dispatch, send]);

  return { drawings: data?.drawings ?? NONE, loaded: data !== undefined, problem, save };
}
