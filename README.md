# BuildPartner.ai

Your AI build partner for [Claude Code](https://claude.com/claude-code). Expert guidance, coaching, and personalized training, delivered as a Claude Code plugin.

- Website: [buildpartner.ai](https://buildpartner.ai)
- Plugin source: [austinmarchese/buildpartner-plugin](https://github.com/austinmarchese/buildpartner-plugin)
- Marketplace: `austinmarchese/buildpartner-plugin`

## Install

```
claude plugin marketplace add austinmarchese/buildpartner-plugin
claude plugin install buildpartner@buildpartner
```

The first time Claude Code starts after install, BuildPartner creates an account, opens your dashboard, and registers the MCP server.

## Skills

BuildPartner ships four skills. Claude Code namespaces a plugin skill as
`/<plugin name>:<skill name>`, so every command is prefixed with `buildpartner`.

### `/buildpartner:build`
Walks you through a BuildPartner build live in your terminal, one step at a time.
Loads each step's prompt, fills it with your project's real context, runs it with
you, and verifies before moving on. Run it bare for the current featured build,
or name a specific one: `/buildpartner:build self-improving-system`.

### `/buildpartner:expert-advice`
Ask any question, get matched to the right expert framework. Covers pricing, content, launch, AI automation, marketing, sales, product strategy, and more. Use it whenever a decision would benefit from a battle-tested framework instead of a generic answer.

### `/buildpartner:improve-system`
Keeps your Claude Code setup sharp. Reviews your sessions, captures learnings, audits for rot, and recaps recent work. Run it weekly to keep your CLAUDE.md, skills, and workflows from drifting.

### `/buildpartner:open-dashboard`
Opens your BuildPartner dashboard in the browser, automatically signed in. Shortcut to your profile, skill usage, quests, and account settings.

## Dashboard

Your [dashboard](https://buildpartner.ai/dashboard) tracks:

- Skill usage and quest progress
- Your AI profile, used to personalize expert advice
- Session activity and recaps
- Account, billing, and subscription

A friendly reminder to run `/buildpartner:improve-system` fires on Mondays and Fridays at session start.

## How it works

The plugin combines four pieces:

| Piece | Role |
|---|---|
| Skills (`plugin/skills/`) | Slash commands that route to the right framework or workflow |
| MCP server (`buildpartner` on npm) | Exposes `get_expert_knowledge` so skills can pull expert frameworks and personal context |
| Hooks (`plugin/hooks/`) | Session-boundary gating, usage flush, plugin auto-update, weekly reminders |
| Web app ([buildpartner.ai](https://buildpartner.ai)) | Dashboard, account, payments, expert knowledge API |

The MCP server ships in the plugin as one built file, `plugin/tools-server/cli.mjs`, which Claude Code starts with the member's own Node. The same code is published as the `buildpartner` npm package for the sign-in command.

## Pricing

A free tier covers your first uses of each skill. After that, upgrade from the dashboard to keep going. Billing runs through Stripe. Cancel any time from the dashboard.

## Update

```
claude plugin marketplace update
claude plugin update buildpartner@buildpartner
```

The plugin also checks for updates at session start and end.

## Uninstall

```
claude plugin uninstall buildpartner@buildpartner
```

## Support

- Questions, bugs, feature requests: [github.com/austinmarchese/buildpartner-plugin/issues](https://github.com/austinmarchese/buildpartner-plugin/issues)
- Email: support@buildpartner.ai

## License

MIT
