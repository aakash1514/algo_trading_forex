# Research chat: browser checklist (manual)

Run once in a real browser before merging `research-chat` (auth-service, research-agent, ml-service and the
frontend running; or the production stack behind Caddy). Each question spends free LLM quota (20 a day).

| # | Do | Expect |
|---|---|---|
| 1 | Open /research, type "What was GBP/USD's return in 2021 on daily bars?", press Enter | The chat appears under Today with the question as title; "Thinking…", "Looking up the data (get_market_stats)…", "Checking every number…" in turn; then the answer with the green "verified" badge; the URL has `?chat=<id>` |
| 2 | Ask a follow-up in the same chat: "And in 2020?" | The answer is about GBP/USD 2020 (the earlier turn is context) |
| 3 | Ask a long question and press Stop while it says "Thinking…" | The button goes back to Send; the answer shows "Stopped. The answer was stopped before a verified answer was ready." |
| 4 | Ask again and refresh the page (F5) while it runs | The chat reopens; the answer shows Stopped (or the in-progress line until the server has saved it) |
| 5 | Open the same chat in a second tab while it answers in the first | The second tab shows "An answer is still running…" and updates by itself when it finishes |
| 6 | Chat menu (…): Rename to 61 characters | "A title at most 60 characters." and Save disabled; 60 characters saves |
| 7 | Pin, then Unpin | The chat moves to Pinned and back to its date group |
| 8 | Archive | It leaves the list; Archived (bottom of the sidebar) shows it; search still finds it, labelled Archived |
| 9 | Sections: + "Majors", Move the chat to it, click Majors | Only that chat is listed; "← All chats" goes back |
| 10 | Delete the section "Majors" (confirm) | The chat is still there, under No section |
| 11 | Delete a chat | The dialog reads "Delete '<title>'? This can't be undone."; after Delete it is gone, and a refresh doesn't bring it back |
| 12 | Search "return 2021" | The chat appears with a short plain-text snippet |
| 13 | Log in as another user (another browser) and open the first user's `?chat=<id>` | "This chat doesn't exist or isn't yours." |
| 14 | DevTools > Network on question 1 | One POST to /api/research/chats, type `text/event-stream`, events arriving over time (not all at the end) |
