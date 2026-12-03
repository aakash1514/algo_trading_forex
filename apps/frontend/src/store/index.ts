import { configureStore } from '@reduxjs/toolkit';
import { useDispatch, useSelector, type TypedUseSelectorHook } from 'react-redux';
import authReducer from './slices/auth.slice';
import marketReducer from './slices/market.slice';
import positionsReducer from './slices/positions.slice';
import accountReducer from './slices/account.slice';
import signalsReducer from './slices/signals.slice';
import replayReducer from './slices/replay.slice';
import liveReducer from './slices/live.slice';
import { baseApi } from './api/base.api';

// One store per page load. makeStore is exported for tests that need two independent pages (two browser
// tabs never share a cache); the app itself only uses `store`.
export const makeStore = () => configureStore({
  reducer: {
    auth: authReducer,
    market: marketReducer,
    positions: positionsReducer,
    account: accountReducer,
    signals: signalsReducer,
    replay: replayReducer,
    live: liveReducer,
    [baseApi.reducerPath]: baseApi.reducer,
  },
  middleware: (getDefaultMiddleware) =>
    getDefaultMiddleware().concat(baseApi.middleware),
});

export const store = makeStore();

export type RootState = ReturnType<typeof store.getState>;
export type AppDispatch = typeof store.dispatch;

// Typed hooks — use these everywhere instead of plain useDispatch/useSelector
export const useAppDispatch = () => useDispatch<AppDispatch>();
export const useAppSelector: TypedUseSelectorHook<RootState> = useSelector;