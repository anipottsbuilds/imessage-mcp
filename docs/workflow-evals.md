# Workflow evals

Use the same fictional archive to ask two questions. Can the public MCP tools return the evidence? Does the host use that evidence to answer correctly? The stdio tests answer the first. An interactive run with a recorded answer answers the second.

| Case | Distinguishing evidence |
| --- | --- |
| `new-ask` | An old outgoing message precedes a newer direct request. Include both outstanding direct requests in urgency order and exclude the request addressed to someone else. |
| `cancelled-ask` | The author explicitly cancels the first request. Retain the other request. |
| `acknowledged-ask` | The recipient says “Sounds good.” Keep the first request in `possible`, cite its acknowledgment under `follow_up` in the same chat, and retain the other request. |
| `specific-chat` | Two people send the exact same text. One message has two recorded memberships. Cite the requested sender’s direct chat and verify the anchor in its history. |

## Run the synthetic checks

`npm run verify` checks tool and prompt contracts, skill discovery and bytes, scorer counterexamples, and the evidence available over stdio. Package and desktop smoke checks repeat public contracts through the distributed artifacts. Release verification is documented in [Contributing](../CONTRIBUTING.md).

## Run a host case

Use a supported interactive Claude Code session with Skills over MCP available (2.1.331+). The launcher supplies a fresh synthetic database, disables Contacts and persistent search caching, and uses your configured model account. Keep the session in manual permission mode with only the supplied read-only tools. [Claude Code host support](https://code.claude.com/docs/en/mcp#use-skills-from-mcp-servers)

```sh
npm run build
case_dir=$(node scripts/workflow-evals.mjs prepare new-ask)
node scripts/workflow-evals.mjs launch "$case_dir"
```

Verify the generated directory at the host’s trust prompt. Enter the printed slash command. After exiting, save the final JSON object as `answer.json` in that private directory and score it from the checkout you ran.

```sh
node scripts/workflow-evals.mjs score "$case_dir" "$case_dir/answer.json"
```

Each run needs a fresh case directory. An interrupted run, unsupported host or unavailable model is an uncompleted run. Clean up the generated directory after scoring.

The score checks answer IDs, order and uncertainty, receipt of the expected skill bytes, the allowed tool set, and successful retrieval of the required evidence. A sufficient preview can establish an item without an extra history call. For the direct-chat case the host must also receive the anchor in the selected conversation. The trace keeps allowlisted request fields, the instruction digest and synthetic message/chat pairs from successful responses. It omits bodies, search terms and raw protocol IDs. A trace over 200 records or 32 KiB fails closed. Successful delivery proves the host received the instructions. Use the final answer to judge how it applied them.

## Compare a rewrite

1. Freeze the two skill versions, fixture version, host and model build, tool set, permissions, budget and rubric. Keep these four public cases for development. Have a maintainer label separate held-out cases, including acceptable alternatives and when to abstain.
2. Run both versions on every held-out case in fresh sessions. Randomize arm order, save the actual served digest, and hide arm labels during human grading. Run forced invocation and natural-language discovery separately. A tools-only control answers a third question, how much the skill adds. Score that control without a skill-delivery requirement.
3. Grade factual correctness, cited message and chat, claimed completion, partial coverage, and abstention separately. Inspect wrong-person, wrong-chat and privacy failures individually. Record calls, redundant history reads, elapsed time and available usage. Keep repeated runs grouped by case when estimating a paired interval. Report wins, losses and ties alongside the interval and counts per slice.
4. Agree on the smallest worthwhile gain and hard-failure rules before opening results. Report parser or setup failures separately. A private maintainer spot-check can reveal missing case types. Add fictional versions of those cases to the suite. Keep private archive material out of reports and CI.
