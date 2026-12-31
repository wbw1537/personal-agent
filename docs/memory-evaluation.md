# Evaluating Recall

Run `npm run eval:memory -- --enhanced --detail` in a development checkout
with the normal dependencies. This exercises the actual read-only research
loop, in-memory SQLite and a temporary sandbox Notes directory. It uses
a scripted planner, no network and an empty graph adapter. Ordinary
`npm test` does not run remote evaluations.

## Reproducing the comparison

Use separate checkouts with the same Node and dependencies. The baseline
fixture commit `d40355f` adds the suite to `75068f9` without changing
the Agent or sandbox. At that commit run `npm run eval:memory -- --detail`.
At `7900884` run the same command for independent pools. On the final
version run both the original command and the one with `--enhanced`.
Use `--dev` for development only. `--only=exact-2,reason-2` selects cases.
`--primary-only` removes the second supplied synonym, testing dependence
on query planning. The fixture never teaches the planner a desired answer.

The 100 synthetic cases use 10 topic variants. The last three variants
are held back from tuning. Templates are shared, so the 30 held-out cases
test variation within these tasks. They cannot estimate daily accuracy.
Each case gets an isolated history. The data intentionally stresses
corrections hidden by summaries, assistant suggestions, older months,
decisions late in long episodes and revisions deep in notes.

The scripted planner supplies the same literal terms to both readers.
Enhanced mode translates an explicit month into local dates and follows
a hit by its evidence ID. The old planner opens the matching episode's
first page. All scores use the last candidate list presented for synthesis,
excluding core and working state. Ordering spans both read rounds.
Recall@6 and @12 average the fraction of target strings present per positive
question. MRR uses the reciprocal rank of the first matching excerpt.
There are 90 positive cases. Five unanswerable and five restricted cases
have no relevant string and stay outside ranking means. Synthetic private
markers must never enter a request or result. Fixed-plan selections are
mechanical. Do not interpret their summaries or abstention as model quality.

## Optional model comparison

With explicit budget authority and the existing OpenRouter key supplied
through `OPENROUTER_APIKEY`, use `npm run eval:memory:agent`. This sends
only the synthetic question, test state, research instructions and retrieved
test evidence to the fixed free model in the runner. No production session,
tool credentials, traces or live MCP are used. Select the same cases
on both versions. The runner uses 20 cases, up to three generations per
case and a 90-second job deadline. Space external runs to respect service
limits. Record failures separately. Do not silently drop them or mix
different models in a pair.

The model receives no test plan or labels. The runner checks that required
strings occur in the answer and cited excerpts. Negative cases require an
empty answer and no selected evidence. Inspect stale mentions, translation,
qualified answers and refusals separately. An explicit statement of
uncertainty with a citation may be sensible yet miss this strict check.
Evidence precision here counts excerpts with target strings, so contextual
citations can lower it. The model endpoint is a test adapter, independent
of the deployed subscription model. Latency measures research only,
excluding fixture setup and pauses between cases. Token counts are provider
reports. Compare completed pairs for cost and show the denominator.

## CR-20261231-514 offline results

On the frozen 90 positive questions, the same search terms and original
page-opening plan give the following results. The expanded plan additionally
uses calendar filters and nearby turns. All plans receive synonyms when
the case provides them. This tests retrieval given a plan.

| Reader and plan | Recall@6 | Recall@12 | MRR |
| --- | ---: | ---: | ---: |
| Original | 47.8% | 47.8% | 0.239 |
| Updated, original plan | 77.8% | 88.9% | 0.764 |
| Updated, expanded plan | 100% | 100% | 0.880 |
| Expanded without supplied synonyms | 88.9% | 88.9% | 0.769 |

On the 27 held-out positive questions, Recall@6 was 48.1%, 77.8% and
100% respectively for the first three rows. Removing the supplied alternate
terms lost all ten paraphrases. The planner still needs to generate useful
words. Correct terms and windows are easier to supply in a fixture than
to infer from natural language.

On the 63 positive development cases, independent pools raised Recall@6
from 47.6% to 71.4%. Date ranges and context expansion took it to 93.7%.
Later note excerpts recovered the remaining four. A temporary reciprocal
rank fusion comparison used the same pools and per-term chronological lists,
with equal weights and k=60. Its MRR was 0.752 versus 0.876 for simple
ordering with the same coverage. The service keeps simple ordering.

The [paired model audit](https://github.com/wbw1537/My_Server/blob/main/audit/2026/2026-12-31__personal-agent-recall-evaluation/audit.md)
records the separate model runs, failures, timing and costs. Preserve the
same denominators when comparing subsequent runs. The runner exits nonzero
for execution failures. Check the score as well, since a completed job
can still give an incorrect answer.
