import type { ProjectTemplateInfo } from '@moonpie/shared';

export interface ProjectTemplate extends Omit<ProjectTemplateInfo, 'files'> {
  files: Record<string, string>;
}

const MOONPIE_MD = (title: string, extra: string): string => `# ${title}

Notes for agents working in this project. Keep this file short and current.

## Rules

- Work only inside this directory. Commands run in a sandbox: nothing outside the project persists.
- Prefer small, verifiable steps. Run what you write.
${extra}`;

/** Built-in project templates. Small on purpose: a starting point an agent can run at once. */
export const TEMPLATES: readonly ProjectTemplate[] = [
  {
    id: 'blank',
    name: 'Blank',
    description: 'An empty workspace with a MOONPIE.md for project instructions.',
    files: {
      'MOONPIE.md': MOONPIE_MD('Project', ''),
    },
  },
  {
    id: 'node-script',
    name: 'Node script',
    description: 'A Node.js script with a test, no dependencies. Run with `node index.mjs`, test with `node --test`.',
    files: {
      'MOONPIE.md': MOONPIE_MD('Node script', '\n## Commands\n\n- Run: `node index.mjs`\n- Test: `node --test`\n'),
      'package.json': `${JSON.stringify({ name: 'project', version: '0.1.0', private: true, type: 'module', scripts: { start: 'node index.mjs', test: 'node --test' } }, null, 2)}\n`,
      'index.mjs': `export function greet(name = 'world') {\n  return \`Hello, \${name}!\`;\n}\n\nif (import.meta.url === \`file://\${process.argv[1]}\`) {\n  console.log(greet(process.argv[2]));\n}\n`,
      'index.test.mjs': `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { greet } from './index.mjs';\n\ntest('greets', () => {\n  assert.equal(greet('Moon-Pie'), 'Hello, Moon-Pie!');\n});\n`,
      '.gitignore': 'node_modules/\n',
    },
  },
  {
    id: 'python-script',
    name: 'Python script',
    description: 'A Python 3 script with a unittest, standard library only. Run with `python3 main.py`.',
    files: {
      'MOONPIE.md': MOONPIE_MD('Python script', '\n## Commands\n\n- Run: `python3 main.py`\n- Test: `python3 -m unittest -v`\n'),
      'main.py': `import sys\n\n\ndef greet(name: str = "world") -> str:\n    return f"Hello, {name}!"\n\n\nif __name__ == "__main__":\n    print(greet(*sys.argv[1:2]))\n`,
      'test_main.py': `import unittest\n\nfrom main import greet\n\n\nclass GreetTest(unittest.TestCase):\n    def test_greets(self):\n        self.assertEqual(greet("Moon-Pie"), "Hello, Moon-Pie!")\n\n\nif __name__ == "__main__":\n    unittest.main()\n`,
      '.gitignore': '__pycache__/\n*.pyc\n.venv/\n',
    },
  },
];

export function templateInfo(): ProjectTemplateInfo[] {
  return TEMPLATES.map((template) => ({ id: template.id, name: template.name, description: template.description, files: Object.keys(template.files) }));
}

export function findTemplate(id: string): ProjectTemplate | undefined {
  return TEMPLATES.find((template) => template.id === id);
}
