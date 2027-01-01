# Web search from Ante Desktop

**Settings → Ante agents → Web search** lists the providers available to the installed app. Provider availability and limits can vary.

| App action | Purpose |
| --- | --- |
| `web.providers` | List search providers |
| `web.search` | Look for relevant sources |
| `web.fetch` | Read selected pages |

See the [action definitions](../src/features/agent-app/model/agentWeb.ts) and [settings view](../src/features/settings/ui/SettingsView.tsx). The browser walkthrough uses scripted results. Testing a real search requires a configured host.
