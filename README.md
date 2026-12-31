# omp-opendesign

An [omp](https://github.com/can1357/oh-my-pi) extension that registers the **OpenDesign** provider (`opendesign`) with a rotating API-key pool.

One provider, many keys: every key is stored as its own `api_key` row in omp's credential pool. When a key runs out of credit (usage/balance limit), omp's normal credential rotation blocks it and resolves the next key — no model fallback chain needed.

## Features

- Single `opendesign` provider (`https://amr-link.open-design.ai/v1`, `openai-responses`).
- Multiple keys in the credential pool with automatic rotation/cooldown on usage limits.
- Live model roster via `models.yml` discovery.
- Key management slash command `/opendesign` (list masked keys, add, remove, seed).
- Masked `/login opendesign` flow.
- Optional env seeding at session start.

## Install

As an omp plugin (recommended):

```bash
omp plugin install github:zhaob1n/omp-opendesign
```

Or copy `opendesign.ts` into `~/.omp/agent/extensions/` (auto-discovered).

## Configuration

### 1. `models.yml`

For the full live model roster, add a provider entry **without an `apiKey`**:

```yaml
# ~/.omp/agent/models.yml
providers:
  opendesign:
    baseUrl: https://amr-link.open-design.ai/v1
    api: openai-responses
    auth: apiKey
    discovery:
      type: openai-models-list
```

> Do **not** put `apiKey` here: a configured `apiKey` outranks the credential store and disables rotation.
>
> Without this entry the extension still works with the two primary models it registers itself (`deepseek-v4.1-flash-eco-1214`, `deepseek-v4.1-flash-1214`); the entry is what enables the live `/v1/models` roster.

### 2. Add keys

- `/login opendesign` — masked prompt, stores one key per invocation
- `/opendesign add [key]` — add a key (prompt when omitted)
- or env, imported at main-session start:

```bash
export OPENDESIGN_API_KEYS="sk-amr-...,sk-amr-..."   # comma/whitespace separated
# or OPENDESIGN_API_KEY, or OPENDESIGN_API_KEY_1..9
```

### 3. Optional: point a role at it

```yaml
modelRoles:
  default: opendesign/deepseek-v4.1-flash-eco-1214:high
  task: opendesign/deepseek-v4.1-flash-eco-1214:high
```

No `retry.fallbackChains` entries are needed for key rotation.

## Commands

| Command | Action |
|---|---|
| `/login opendesign` | Add one key (masked prompt) |
| `/opendesign` / `/opendesign list` | List stored keys (masked) and block state |
| `/opendesign add [key]` | Add a key |
| `/opendesign remove` | Delete a stored key |
| `/opendesign seed` | Import keys from `OPENDESIGN_API_*` now |

## How rotation works

- Keys are stored as separate `api_key` rows (`source: "login"`) for provider `opendesign`.
- On a usage/balance limit (`AIError` UsageLimit: 402, quota/credit wording, …) omp blocks the failing key and resolves the next unblocked one.
- A session sticks to one key until it fails, then moves to a sibling.
- Discovery and requests use the resolved pool key; no `apiKey` override in `models.yml`.

## Notes / limitations

- `OPENDESIGN_API_*` env vars are not a provider env mapping; they are only imported into the pool at main-session start (or `/opendesign seed`).
- The extension registers an `oauth` login block purely as the validation waiver that lets the provider declare models without a config `apiKey`; requests still use plain API-key (`Authorization: Bearer`) shaping for `openai-responses`.
- `omp auth import` collapses multiple `api_key` rows for one provider into a single row; prefer the auth broker or per-machine `/opendesign add` when migrating machines.
- Verified against omp 19.9.1.
