// Ante's own feature clips, scene for scene.
export const EPISODES = [
  {
    num: '03',
    label: 'Goal',
    series: 'Feature',
    scenes: [
      {
        type: 'hook',
        words: ['Define done.', 'Ante loops.', 'Until it’s true.'],
        hot: 2,
      },
      {
        type: 'terminal',
        side: 'right',
        eyebrow: 'Goal sessions',
        header: ['ante', '~/project'],
        title: ['Set a *goal*.', 'Loop to green.'],
        sub: 'Ante runs turns and judges the condition after each one.',
        lines: [
          {
            type: 'input',
            text: '/goal all tests pass and clippy is clean',
          },
          {
            type: 'tool',
            verb: 'run',
            arg: 'cargo test',
            spin: true,
            done: '',
          },
          {
            type: 'out',
            cls: 'no',
            text: '  3 failing',
          },
          {
            type: 'tool',
            verb: 'edit',
            arg: 'src/parser.rs',
            meta: '+4 −2',
          },
          {
            type: 'tool',
            verb: 'run',
            arg: 'cargo test',
            spin: true,
            done: '',
          },
          {
            type: 'out',
            cls: 'no',
            text: '  1 failing',
          },
          {
            type: 'tool',
            verb: 'edit',
            arg: 'src/lexer.rs',
            meta: '+1 −1',
          },
          {
            type: 'tool',
            verb: 'run',
            arg: 'cargo test && cargo clippy',
            spin: true,
            done: 'clean',
          },
          {
            type: 'ok',
            text: '*Goal met*',
          },
        ],
      },
      {
        type: 'statement',
        lines: ['Stops when it’s *met*.', 'Or unreachable.', 'Or capped.'],
        sub: 'Check it with /goal. Stop it with /goal clear. Server clients use Op::Goal.',
      },
      {
        type: 'end',
      },
    ],
  },
  {
    num: '05',
    label: 'Steering',
    series: 'Feature',
    scenes: [
      {
        type: 'hook',
        words: ['It’s working.', 'You spot a miss.', 'Steer. Don’t stop.'],
        hot: 2,
      },
      {
        type: 'terminal',
        side: 'right',
        eyebrow: 'Steering',
        header: ['ante', '~/project'],
        title: ['Mid-turn?', '*Steer it.*'],
        sub: 'Type while Ante works, then press Ctrl+S to send it into the running turn.',
        lines: [
          {
            type: 'input',
            text: 'rename Config to Settings across the crate',
          },
          {
            type: 'tool',
            verb: 'edit',
            arg: 'src/config.rs',
            meta: '+12 −12',
          },
          {
            type: 'tool',
            verb: 'edit',
            arg: 'src/main.rs',
            spin: true,
            done: '+3 −3',
          },
          {
            type: 'input',
            text: 'also update the tests',
            delay: -0.6,
          },
          {
            type: 'out',
            cls: 'm',
            text: '  Ctrl+S · steering the running turn',
          },
          {
            type: 'tool',
            verb: 'edit',
            arg: 'tests/config.rs',
            spin: true,
            done: '+6 −6',
          },
          {
            type: 'ok',
            text: 'Renamed in 3 files, tests included.',
          },
        ],
      },
      {
        type: 'terminal',
        side: 'left',
        eyebrow: 'Bash mode',
        header: ['ante', '~/project'],
        title: ['Shell output', 'is *context*.'],
        sub: 'Shell output from ! becomes context for your next message.',
        lines: [
          {
            type: 'input',
            text: '!cargo test',
          },
          {
            type: 'out',
            cls: 'no',
            text: 'test parser_rejects_empty_input ... FAILED',
          },
          {
            type: 'gap',
          },
          {
            type: 'input',
            text: 'explain this failure and fix its cause',
          },
          {
            type: 'tool',
            verb: 'edit',
            arg: 'src/parser.rs',
            spin: true,
            done: '+2 −0',
          },
          {
            type: 'out',
            cls: 'm',
            text: '› run the full test suite    (Tab to accept)',
          },
        ],
      },
      {
        type: 'statement',
        lines: ['Ctrl+S to *steer*.', 'Esc to stop.'],
        sub: 'Interrupting keeps the context, so you correct course instead of starting over.',
      },
      {
        type: 'end',
      },
    ],
  },
  {
    num: '02',
    label: 'Offline',
    series: 'Feature',
    scenes: [
      {
        type: 'hook',
        words: ['No key.', 'No account.', 'No internet.'],
        hot: 2,
      },
      {
        type: 'terminal',
        side: 'right',
        eyebrow: 'Offline',
        header: ['zsh', '~/project'],
        title: ['One flag.', '*Fully local.*'],
        sub: 'With a GGUF on disk, --offline-model runs the full agent loop on your hardware.',
        lines: [
          {
            type: 'cmd',
            text: 'ante --offline-model qwen.gguf -p "explain this"',
          },
          {
            type: 'tool',
            verb: 'start',
            arg: 'llama.cpp · Metal',
            spin: true,
            done: 'model loaded',
          },
          {
            type: 'gap',
          },
          {
            type: 'out',
            cls: '',
            text: 'main.rs parses the CLI flags, loads the config,',
          },
          {
            type: 'out',
            cls: '',
            text: 'then hands control to the server loop in run().',
          },
        ],
      },
      {
        type: 'terminal',
        side: 'left',
        eyebrow: 'In the TUI',
        header: ['ante', '~/project'],
        title: ['Pick a model.', '*It loads.*'],
        sub: '/offline-mode finds GGUF files on disk and estimates memory before loading.',
        lines: [
          {
            type: 'input',
            text: '/offline-mode',
          },
          {
            type: 'menu',
            title: 'Local models',
            items: ['~/models/qwen.gguf', '~/models/gemma.gguf', '~/models/coder.gguf'],
            pick: 0,
            result: 'qwen.gguf',
          },
          {
            type: 'tool',
            verb: 'load',
            arg: 'metadata · tensors · GPU offload',
            spin: true,
            done: 'ready',
          },
        ],
      },
      {
        type: 'columns',
        eyebrow: 'Engine',
        title: 'Matched to *your hardware*.',
        items: [
          {
            cmd: 'Metal',
            k: 'macOS',
            lbl: 'Apple GPUs',
          },
          {
            cmd: 'CUDA',
            k: 'Linux',
            lbl: 'NVIDIA, matched to compute capability',
          },
          {
            cmd: 'Vulkan',
            k: 'Linux',
            lbl: 'Other GPUs',
          },
          {
            cmd: 'CPU',
            k: 'Linux',
            lbl: 'No GPU needed',
          },
        ],
        plain: true,
      },
      {
        type: 'statement',
        lines: ['*Local* when it fits.', 'Hosted when it doesn’t.'],
        sub: 'Switch between local and hosted models with /providers, mid-session.',
      },
      {
        type: 'end',
      },
    ],
  },
  {
    num: '04',
    label: 'Approvals',
    series: 'Feature',
    scenes: [
      {
        type: 'hook',
        words: ['Ask first.', 'Grant narrowly.', 'Say no, with a reason.'],
        hot: 1,
      },
      {
        type: 'terminal',
        side: 'right',
        eyebrow: 'Approvals',
        header: ['ante', '~/project'],
        title: ['One yes.', 'Stays *scoped*.'],
        sub: 'Approving cargo test -p foo grants Bash(cargo test *) until you exit.',
        lines: [
          {
            type: 'input',
            text: 'run the tests for foo and bar',
          },
          {
            type: 'approval',
            title: 'Run *cargo test -p foo*?',
            items: ['Yes', 'Yes, for this session', 'Always (save the rule)', 'No', 'No, and say why'],
            pick: 1,
            result: 'Session grant: *Bash(cargo test *)*',
          },
          {
            type: 'tool',
            verb: 'run',
            arg: 'cargo test -p foo',
            spin: true,
            done: 'ran',
          },
          {
            type: 'tool',
            verb: 'run',
            arg: 'cargo test -p bar',
            meta: 'no prompt: grant covers it',
          },
        ],
      },
      {
        type: 'terminal',
        side: 'left',
        eyebrow: 'Reject',
        header: ['ante', '~/project'],
        title: ['Say no.', '*Say why.*'],
        sub: 'Your reason goes back to the model, and it changes approach.',
        lines: [
          {
            type: 'approval',
            title: 'Run *curl -X DELETE api/users/42*?',
            items: ['Yes', 'Yes, for this session', 'Always (save the rule)', 'No', 'No, and say why'],
            pick: 4,
          },
          {
            type: 'input',
            text: 'use the read-only endpoint',
          },
          {
            type: 'tool',
            verb: 'run',
            arg: 'curl api/users/42',
            spin: true,
            done: 'read only',
          },
        ],
      },
      {
        type: 'columns',
        eyebrow: 'Modes',
        title: 'Your call, *live*.',
        items: [
          {
            cmd: 'strict',
            k: 'Default',
            lbl: 'Read-only commands run. The rest asks.',
          },
          {
            cmd: 'auto',
            k: 'Shift+Tab',
            lbl: 'Runs unless a command looks dangerous',
          },
          {
            cmd: 'yolo',
            k: 'Session only',
            lbl: 'No prompts, no rules. Never saved.',
          },
        ],
      },
      {
        type: 'statement',
        lines: ['Every command', 'in the chain', 'is *checked*.'],
        sub: 'npm run build && rm -rf / is still caught when npm run * is allowed.',
      },
      {
        type: 'end',
      },
    ],
  },
  {
    num: '01',
    label: 'Headless',
    series: 'Feature',
    scenes: [
      {
        type: 'hook',
        words: ['No UI.', 'No babysitting.', 'Just ante -p.'],
        hot: 2,
      },
      {
        type: 'terminal',
        side: 'right',
        eyebrow: 'Headless',
        header: ['zsh', '~/project'],
        title: ['Pipe in a task.', '*Get the result.*'],
        sub: 'ante -p runs one task from any shell or script, and reads stdin when piped.',
        lines: [
          {
            type: 'cmd',
            text: 'git diff main | ante -p "write release notes"',
          },
          {
            type: 'tool',
            verb: 'read',
            arg: 'stdin',
            spin: true,
            done: 'diff loaded',
          },
          {
            type: 'gap',
          },
          {
            type: 'out',
            cls: '',
            text: '## Release notes',
          },
          {
            type: 'out',
            text: '- Fix off-by-one in tokenize()',
          },
          {
            type: 'out',
            text: '- Add --json flag to export',
          },
          {
            type: 'out',
            text: '- Faster cold start for the CLI',
          },
        ],
      },
      {
        type: 'columns',
        eyebrow: 'Flags',
        title: 'One flag per *job*.',
        items: [
          {
            cmd: '--output-format',
            k: 'json · human · minimal',
            lbl: 'Output for pipelines',
          },
          {
            cmd: '--check',
            k: 'Verify',
            lbl: 'A check after the task',
          },
          {
            cmd: '--permission-mode',
            k: 'strict · auto · yolo',
            lbl: 'How much it may do',
          },
          {
            cmd: '--profile',
            k: 'Config',
            lbl: 'Named settings per job',
          },
        ],
        sub: 'Resume any saved session later with -r.',
      },
      {
        type: 'statement',
        lines: ['Cron it.', 'CI it.', '*Script it.*'],
      },
      {
        type: 'end',
      },
    ],
  },
]
