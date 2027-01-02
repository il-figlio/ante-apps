// Release notes from antigma.exe.xyz/changelog. s is the line used on screen; words and open are used when the note leads.
const N = (g, t, s, o = {}) => ({ g, t, s, ...o })
export const RELS = [
  {
    v: 'v0.5.1',
    d: '31 Dec 2026',
    D: 'December 31, 2026',
    n: [
      N(
        'Added',
        '`ante mcp call <server> <tool>` calls one MCP tool and prints only its result.',
        'Call one MCP tool from the shell',
        {
          on: 1,
          words: ['One tool.', 'One call.', 'Just the result.'],
          open: {
            type: 'terminal',
            eyebrow: 'New in 0.5.1',
            title: ['One tool.', '*One call.*'],
            sub: 'Calls one MCP tool and prints only its result.',
            side: 'right',
            header: ['zsh', '~/project'],
            lines: [
              { type: 'cmd', text: 'ante mcp call <server> <tool>' },
              { type: 'ok', text: 'prints only the result' },
            ],
            camera: 'push',
            min: 4,
          },
        },
      ),
      N(
        'Added',
        'On Antix, Claude Sonnet 5.6 and Opus 5.6 replace 5.5, and Kimi K3.2 Flash is new.',
        'Sonnet 5.6, Opus 5.6 and Kimi K3.2 Flash on Antix',
        { on: 1 },
      ),
      N('Changed', 'Python in Bash commands runs unbuffered.', 'Python in Bash commands runs unbuffered'),
      N(
        'Changed',
        'A retried model call names the cause, such as a provider server error.',
        'Retried model calls name the cause',
        { on: 1 },
      ),
      N('Changed', 'The download is about 14% smaller.', 'The download is about 14% smaller', { on: 1 }),
      N('Fixed', 'Compaction keeps your history.', 'Compaction keeps your history', { on: 1 }),
      N('Fixed', 'Markdown tables no longer break short words.', 'Markdown tables stop breaking short words'),
      N('Fixed', 'A crashed subagent is reported as failed.', 'Crashed subagents are reported as failed'),
    ],
  },
  {
    v: 'v0.5.0',
    d: '25 Dec 2026',
    D: 'December 25, 2026',
    n: [
      N(
        'Added',
        'Background subagents: the Agent call returns at once and the report arrives when it is done.',
        'Subagents run in the background',
        {
          on: 1,
          words: ['Send it off.', 'Keep working.', 'Get the report.'],
          open: {
            type: 'split',
            eyebrow: 'Subagents',
            title: 'Now in the *background*',
            left: { label: 'Send', lines: ['The Agent call', 'returns at once'] },
            right: { label: 'Receive', lines: ['The report arrives', 'when it is done'] },
            camera: 'drift',
            min: 4,
          },
        },
      ),
      N(
        'Added',
        'Stop one subagent from the agents panel with Backspace or Delete.',
        'Stop a single subagent',
        { on: 1 },
      ),
      N('Added', 'The agents panel shows how full each context is.', 'See how full each context is', {
        on: 1,
      }),
      N('Changed', 'Read returns up to 100 KB per page.', 'Read returns up to 100 KB per page'),
      N('Changed', 'The terminal app uses much less CPU when idle.', 'Much less CPU when idle', { on: 1 }),
      N('Fixed', 'Ctrl-R history search no longer crashes on uppercase.', 'Ctrl-R search handles uppercase'),
    ],
  },
  {
    v: 'v0.4.8',
    d: '14 Dec 2026',
    D: 'December 14, 2026',
    n: [
      N(
        'Added',
        'Keyboard shortcuts in `/config`: rebind steer, newline and the transcript toggle.',
        'Rebind your shortcuts in /config',
        {
          on: 1,
          words: ['Your hands.', 'Your shortcuts.'],
          open: {
            type: 'terminal',
            eyebrow: 'New in 0.4.8',
            title: ['Your *keys*.', 'Your call.'],
            sub: 'Rebind steer, newline and the transcript toggle.',
            side: 'right',
            header: ['ante', '~/project'],
            lines: [
              { type: 'input', text: '/config' },
              { type: 'out', cls: 'm', text: '  Keyboard shortcuts' },
              { type: 'out', cls: '', text: '  Steer' },
              { type: 'out', cls: '', text: '  Newline' },
              { type: 'out', cls: '', text: '  Transcript toggle' },
            ],
            camera: 'push',
            min: 4,
          },
        },
      ),
      N(
        'Changed',
        'Bash commands wait up to 60 seconds before moving to the background. It was 10.',
        'Bash waits 60 seconds, up from 10',
        { on: 1 },
      ),
      N('Changed', 'The release binary is about 250 KB smaller.', 'A binary about 250 KB smaller'),
      N('Fixed', 'Typing stays fast after a large paste.', 'Typing stays fast after a large paste', {
        on: 1,
      }),
      N(
        'Fixed',
        '`/diff` can no longer open the wrong untracked file.',
        '/diff opens the right untracked file',
        { on: 1 },
      ),
    ],
  },
]
