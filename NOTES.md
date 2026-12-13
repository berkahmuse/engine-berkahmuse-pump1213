# Grade record — fixer session 2026-12-13

Local grade with the official kit harness (`grade-local --driver process`;
docker is not installed on this machine, so the kit's process driver was
used — same replay, unisolated, no image digest recorded).

Baseline as shipped (2de6ef7, clip 0.05 SOL): net PnL -0.052189185 SOL,
68 counted round-trip mints, max drawdown 0.8558169%, compliant, fees
0.091983221 SOL over 76 round trips — fees and curve impact were eating
the bounce edge.

Tuning sweep in this session (each variant graded on the full dev
window): clip 0.03 SOL -> -0.031446308 SOL; 0.02 -> -0.027775601;
0.015 -> -0.025004027. Smaller clips pay proportionally less impact and
curve fee per round trip while the entry signal is unchanged. Shipped:
CLIP_LAMPORTS = 0.015 SOL, MIN_CLIP_LAMPORTS = 0.012 SOL (still above
the 0.01 SOL guardrail buy bar).

Final shipped grade (re-graded after commit, twice, byte-identical
action logs):
- Net PnL: -0.025004027 SOL (-25,004,027 lamports).
- Guardrail: 69 counted round-trip mints (bar: >= 20, buy >= 0.01 SOL).
- Max drawdown: 0.3212870% (bar: <= 50%).
- Round trips 78, fills 155, win rate 26.9%, fees 0.029149535 SOL.
- Honest note: still below hold-cash on the dev window; the clip cut
  halved the loss but did not flip the sign. The selective core-book
  sibling entry carries the strongest grade of the three.

## Rewrite session 2026-12-13 (evening)

main.ts was rewritten from scratch in a fresh session (the original
builder session was lost, so its transcript could not reproduce the
shipped code). Same strategy and parameters as the README describes:
dip-buy mean reversion, 0.015 SOL clip, 0.012 SOL minimum clip,
inflow-confirmed bounce entries, tight stop / breakeven lock / trailing
exits, 25000-slot per-mint cooldown. Two genuine differences from a
first draft, found by grading: exit gain is measured on the gross spot
mark (marking net of fees fired the stop on entry noise), and a failed
or rejected sell clears its sent flag so the exit can retry instead of
stranding the position.

Grade progression this session (`grade-local --driver process
--worktree`): net-liquidation exits -0.055774802 SOL; gross-mark exits
-0.031040411; plus sell-retry -0.018653108 SOL.

Final grade: net PnL -0.018653108 SOL, 69 counted round-trip mints
(bar >= 20), max drawdown 0.2769945% (bar <= 50%), 80 round trips,
160 fills, win rate 27.5%, fees 0.029986693 SOL curve + 0.01722 SOL tx,
guardrails met, L1 regrade reproduced byte for byte.
action_log_sha256 9724becb8a35de7b72806327be72b02ae9a7906a8755ac26dc6994d902e3b72b.
Honest note: still below hold-cash on the dev window, but better than
the previous shipped grade (-0.025004027 SOL).
