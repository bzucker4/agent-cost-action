# Agent Cost Report

[![CI](https://github.com/bzucker4/agent-cost-action/actions/workflows/ci.yml/badge.svg)](https://github.com/bzucker4/agent-cost-action/actions/workflows/ci.yml)
[![Sponsor](https://img.shields.io/badge/Sponsor-GitHub%20Sponsors-ea4aaa)](https://github.com/sponsors/bzucker4)

See what an AI agent run is likely to cost before you merge. This GitHub Action turns token counts into a USD estimate and writes it to the job summary.

**Start with one workflow.** [Add the reporting step](#quick-start), compare its estimate with your provider’s usage data, then decide whether to [enforce a budget](#pricing-and-budget-behavior). For review, you can also [update a single PR comment](#pull-request-comments).

The Action runs on Node.js 24 with zero package dependencies. Summary and report generation run locally on the runner with no model keys or GitHub API calls.

**How much of the budget is left?**

![Example for Agent Cost Report. Run budget, $1.00. Estimated usage, $0.72. Remaining budget, $0.28.](docs/atlas-example.png)

With a $1.00 budget, a $0.72 estimate leaves $0.28. Compare the estimate with provider usage before enforcing a limit.

## Quick start

Add this after a step with ID `agent` that emits `input_tokens`, `output_tokens`, and optionally `cache_read_tokens`. Set the actual provider and serving model for your agent. This job can use `permissions: {}` if its other steps also require no GitHub API permissions.

```yaml
- name: Estimate agent cost
  id: costs
  uses: bzucker4/agent-cost-action@v1.0.0
  with:
    provider: openai
    model: gpt-5-mini
    input-tokens: ${{ steps.agent.outputs.input_tokens }}
    output-tokens: ${{ steps.agent.outputs.output_tokens }}
    cache-read-tokens: ${{ steps.agent.outputs.cache_read_tokens }}
    budget-usd: '0.50'
    budget-mode: warn

- name: Upload cost report
  if: ${{ !cancelled() && steps.costs.outputs.report-path != '' }}
  uses: actions/upload-artifact@b7c566a772e6b6bfb58ed0dc250532a479d7789f # v6
  with:
    name: agent-cost-report
    path: ${{ steps.costs.outputs.report-path }}
    if-no-files-found: error
```

Use a distinct artifact name for each matrix job. The upload condition preserves JSON even when a budget fails the reporting step.

## Claude Code Action

Give your existing [Claude Code Action](https://github.com/anthropics/claude-code-action) step the ID `claude` and add the following directly after it. You can use the execution file with Claude's usual console output setting. Keep the execution file private because it can contain conversation and tool data.

```yaml
- name: Report Claude usage
  id: costs
  if: ${{ !cancelled() && steps.claude.outputs.execution_file != '' }}
  uses: bzucker4/agent-cost-action@v1.0.0
  with:
    format: claude-code
    usage-file: ${{ steps.claude.outputs.execution_file }}
```

The adapter reads the final `type: result` event's per-model `modelUsage` totals. It uses the pricing table even when Claude supplies a `costUSD` field. Add the same upload step to save the generated report.

## GitHub Agentic Workflows

Set `workflows` to the exact name of your existing agentic workflow. This example downloads the completed agent run's `agent-artifacts` archive, finds its proxy usage file, and reports from a separate read-only workflow. Confirm the artifact appears under the source run's **Artifacts** before adopting this snippet.

```yaml
name: Report agent cost
on:
  workflow_run:
    workflows: ['My agentic workflow']
    types: [completed]
permissions:
  actions: read
jobs:
  costs:
    runs-on: ubuntu-latest
    steps:
      - name: Download agent artifact
        uses: actions/download-artifact@37930b1c2abaa49bbe596cd826c3c89aef350131 # v7
        with:
          name: agent-artifacts
          path: agent-artifacts
          run-id: ${{ github.event.workflow_run.id }}
          github-token: ${{ github.token }}
      - name: Locate exactly one usage file
        id: usage
        shell: bash
        run: |
          mapfile -d '' -t files < <(find agent-artifacts -type f -name token-usage.jsonl -print0)
          if (( ${#files[@]} != 1 )); then
            echo 'Expected exactly one token-usage.jsonl in agent-artifacts.' >&2
            exit 1
          fi
          if [[ "${files[0]}" == *$'\n'* || "${files[0]}" == *$'\r'* ]]; then
            echo 'Invalid usage file path.' >&2
            exit 1
          fi
          printf 'path=%s\n' "${files[0]}" >> "$GITHUB_OUTPUT"
      - name: Report proxy usage
        id: costs
        uses: bzucker4/agent-cost-action@v1.0.0
        with:
          usage-file: ${{ steps.usage.outputs.path }}
          budget-usd: '1'
          budget-mode: warn
      - name: Upload cost report
        if: ${{ !cancelled() && steps.costs.outputs.report-path != '' }}
        uses: actions/upload-artifact@b7c566a772e6b6bfb58ed0dc250532a479d7789f # v6
        with:
          name: agent-cost-report
          path: ${{ steps.costs.outputs.report-path }}
```

Reports generated by this follow-up workflow appear on its own run. The source workflow's status is already final. GitHub documents the proxy file in its [token-usage schema](https://github.com/github/gh-aw-firewall/blob/main/schemas/token-usage.schema.json).

## Generic JSON or JSONL

Pass `usage-file` with one JSON object, a JSON array, or one JSON object per line. Each record must have a provider, model, and non-negative integer input and output counts. Cache counts default to zero. This example includes cache reads inside OpenAI's input count.

```json
{"provider":"openai","model":"gpt-5-mini","input_tokens":12000,"output_tokens":1400,"cache_read_tokens":8000,"input_tokens_include_cache":true}
```

Provider defaults follow the documented cache semantics: Anthropic cache counts are additive, while OpenAI, Google, Azure OpenAI, and Copilot usage defaults to inclusive. Set `input_tokens_include_cache` per record or `input-includes-cache` for direct inputs to override this behavior. Supply billed output totals including any reasoning already reported by your provider. Give the Action one usage source per invocation and count each API call once.

## Pull request comments

In a same-repository `pull_request` workflow, grant `pull-requests: write` at job level and add `comment: 'true'` to the reporting step. Use the built-in `GITHUB_TOKEN` as supplied by the Action's default. The Action updates its own bot comment using `comment-key`. Use different keys for independent reports, and a job-level concurrency group per PR and key to serialize updates. Fork PRs and other events skip commenting. API failures produce a warning and preserve the report.

## Inputs and outputs

| Input | Purpose | Default |
| --- | --- | --- |
| `usage-file` | Runner-local usage file, up to 32 MiB | Direct inputs |
| `format` | `token-usage` or `claude-code` | `token-usage` |
| `provider`, `model`, `input-tokens`, `output-tokens` | Required in direct mode | |
| `cache-read-tokens`, `cache-write-tokens` | Optional direct cache counts | `0` |
| `input-includes-cache` | Override cache inclusion for direct inputs | Provider default |
| `budget-usd` | Threshold in USD per invocation | Disabled |
| `budget-mode` | `warn` or `fail` | `warn` |
| `comment` | Enable PR comments | `false` |
| `comment-key` | Stable identifier for the PR comment | `agent-cost` |
| `github-token` | Token for PR comments | `github.token` |

| Output | Purpose |
| --- | --- |
| `estimated-cost-usd` | Exact decimal USD string for priced records |
| `estimate-complete` | Whether every record has a usable rate |
| `budget-status` | `disabled`, `within`, `exceeded`, or `unknown` |
| `report-path` | Absolute path to compact, machine-readable usage and cost data |

The JSON report includes its schema version, pricing revision, run metadata, per-model token counts and rates, unpriced record counts, and budget status. It carries usage counts and model identifiers only, with no raw prompts, responses or execution logs.

## Pricing and budget behavior

The [pricing table](src/pricing.json) records its revision, rate columns, aliases, and provider sources. Prices use standard USD per million tokens. The estimator multiplies each token class by its rate and sums the charges. Anthropic cache-write estimates assume a five-minute cache. Google estimates use standard Gemini Developer API text rates. Subscription billing, regional and negotiated rates, service tiers, long-context surcharges, tool usage, and cache storage fees are outside the estimate.

Model IDs use exact catalog matches and documented aliases. Records with unknown models or unsupported token classes still contribute token counts. They appear as unpriced and their costs are excluded from the subtotal. In `warn` mode, overspend or an unverifiable budget produces a warning. In `fail` mode, either fails the step after writing the report. An estimate equal to the budget passes if usage is fully priced. Missing or malformed usage fails with an input error. Budget gates evaluate after usage is incurred.

The pricing table is reviewed before a release and updated when provider rate changes are reported. Each pricing change gets a new revision. Existing release tags keep their original rates. Rate or model additions should include a provider source and a fixture or targeted test.

## Support ongoing maintenance

GitHub Sponsors helps fund pricing updates, adapter maintenance, and compatibility testing. [Sponsor @bzucker4](https://github.com/sponsors/bzucker4).

[MIT license](LICENSE) · [Changelog](CHANGELOG.md)
