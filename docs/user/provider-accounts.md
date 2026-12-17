# Codex & Antigravity accounts

Manage all Codex and Antigravity accounts for an environment from one place in **Settings → Providers**.

## What you see per environment

Select a single environment (your local machine or a connected remote machine) in **Settings → Providers** to view its Codex and Antigravity accounts:

- **Alias**: Your custom display name for each account.
- **Availability and sign-in status**: Whether the account is signed in, needs sign-in or connection, is disabled, or needs attention.
- **Subscription or billing type**:
  - **Codex**: Distinguishes ChatGPT subscriptions (with plan tier when reported), OpenAI API key, Amazon Bedrock, and custom API endpoints. When a CLI account has not reported its billing type yet, Quixotic leaves it blank instead of guessing.
  - **Antigravity**: Distinguishes subscription plans (**Google subscription**, **Gemini Enterprise**) from pay-per-use billing (**Vertex AI / Agent Platform**, **Gemini API key**).
- **Usage windows**: When a signed-in subscription reports active quota windows, each non-expired window shows its remaining percentage and reset countdown. Pay-per-use accounts and accounts without reported limits do not show synthetic numbers.

Each environment stores its own accounts and default selection independently—changes apply only to the selected environment.

## Add an account

From **Settings → Providers**:

- **Add Codex**:
  - **ChatGPT subscription**: Creates a managed Codex account and walks you through ChatGPT browser sign-in.
  - **Codex CLI or API**: Configures an existing `codex` CLI login, a shadow home for a second CLI login, or a custom endpoint. See [Codex](./providers-codex.md) for shadow-home setup.
- **Add Antigravity**:
  - **Google account (subscription)** or **Gemini Enterprise (subscription)**: Creates a subscription-backed Antigravity account.
  - **Vertex AI (Agent Platform)** or **Gemini API key**: Creates a pay-per-use Antigravity account using a GCP project/location or API key. See [Antigravity](./providers-antigravity.md) for sign-in and credential details.

After adding an account, complete runtime installation or sign-in in the provider's setup panel on the same page.

## Manage accounts and default model

From each account's actions menu you can:

- **Sign in / Re-authenticate**: Opens the account's setup and sign-in controls.
- **Rename**: Updates the alias shown in Settings and the model picker. Clearing the alias restores the provider's default name.
- **Set as default**: Sets the environment's default account and model for new threads.
- **Remove / Reset to default**: Removes a custom account or resets a modified built-in slot back to its defaults (after confirmation).

Use **Default account & model** in the same section to choose any available account, model, and reasoning effort for new threads on the selected environment, or reset it back to automatic selection. Projects can still override the default model in project settings.

## Permissions and managed policies

- **Read-only sessions** (without provider management permission) can view accounts and their details, but cannot add, sign in, rename, or remove accounts.
- **Settings write permission** is required to change the default account and model.
- **Organization policies** can restrict allowed providers, lock sign-in methods, or lock the default model setting; locked controls explain which organization policy applies.
