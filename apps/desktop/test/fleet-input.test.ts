import { describe, expect, it } from 'vitest';
import { detectDelimiter, detectFormat, expandTemplate, parseCsv, parseInputs, parseJsonl, parseLines, shortLabel, tasksAcrossTargets, tasksFromPrompts, tasksFromTemplate, templatePlaceholders } from '../src/shared/fleet-input';

describe('CSV', () => {
  it('parses quotes, doubled quotes and newlines inside quotes', () => {
    const t = parseCsv('name,prompt\n"Smith, J","say ""hi""\nthen leave"\nplain,ok\n');
    expect(t.errors).toEqual([]);
    expect(t.header).toEqual(['name', 'prompt']);
    expect(t.rows).toEqual([{ name: 'Smith, J', prompt: 'say "hi"\nthen leave' }, { name: 'plain', prompt: 'ok' }]);
  });
  it('detects ; and tab delimiters and strips a BOM', () => {
    expect(detectDelimiter('a;b;c\n1;2;3')).toBe(';');
    expect(detectDelimiter('a\tb\n1\t2')).toBe('\t');
    expect(detectDelimiter('a,b\n1,2')).toBe(',');
    expect(parseCsv('﻿a;b\r\n1;2\r\n').rows).toEqual([{ a: '1', b: '2' }]);
    expect(parseCsv('a\tb\n1\t2').rows).toEqual([{ a: '1', b: '2' }]);
  });
  it('reports ragged rows, unclosed quotes and duplicate headers', () => {
    const ragged = parseCsv('a,b\n1,2,3\n4\n');
    expect(ragged.rows).toEqual([{ a: '1', b: '2' }, { a: '4', b: '' }]);
    expect(ragged.errors.join(' ')).toMatch(/Row 2 has 3 cells/);
    expect(parseCsv('a,b\n1,"oops\n').errors.join(' ')).toMatch(/Line 2: a quoted field is never closed/);
    expect(parseCsv('a,a\n1,2\n').errors.join(' ')).toMatch(/more than once/);
  });
  it('names empty headers, skips blank lines and handles empty input', () => {
    expect(parseCsv('a,,c\n\n1,2,3\n').header).toEqual(['a', 'column2', 'c']);
    expect(parseCsv('a,b\n\n\n1,2\n').rows).toHaveLength(1);
    expect(parseCsv('').errors).toEqual(['The input is empty.']);
  });
});

describe('JSONL', () => {
  it('reads objects, strings and numbers; stringifies nested values', () => {
    const t = parseJsonl('{"prompt":"a","n":1,"o":{"x":1},"z":null}\n"just text"\n\n42\n');
    expect(t.errors).toEqual([]);
    expect(t.rows).toEqual([{ prompt: 'a', n: '1', o: '{"x":1}', z: '' }, { input: 'just text' }, { input: '42' }]);
    expect(t.header).toEqual(['prompt', 'n', 'o', 'z', 'input']);
  });
  it('reports bad lines with their numbers', () => {
    const t = parseJsonl('{"a":1}\n{broken\n[1,2]\n');
    expect(t.rows).toHaveLength(1);
    expect(t.errors).toEqual(['Line 2: not valid JSON.', 'Line 3: expected an object or a string.']);
  });
});

describe('lines and format detection', () => {
  it('splits by line, or by --- blocks when present', () => {
    expect(parseLines('one\n\n two \r\nthree')).toEqual(['one', 'two', 'three']);
    expect(parseLines('first\nline two\n---\nsecond\n----\n\n')).toEqual(['first\nline two', 'second']);
  });
  it('detects formats', () => {
    expect(detectFormat('')).toBe('lines');
    expect(detectFormat('{"a":1}\n{"a":2}')).toBe('jsonl');
    expect(detectFormat('"quoted"\n"other"')).toBe('jsonl');
    expect(detectFormat('a,b\n1,2\n3,4')).toBe('csv');
    expect(detectFormat('Fix the bug, then test\nWrite docs')).toBe('lines');
    expect(detectFormat('single,line')).toBe('lines');
    expect(detectFormat('{not json}\nplain')).toBe('lines');
  });
  it('parseInputs honours an explicit format', () => {
    expect(parseInputs('a,b\n1,2', 'lines').rows).toEqual([{ input: 'a,b' }, { input: '1,2' }]);
    expect(parseInputs('a,b\n1,2', 'csv').rows).toEqual([{ a: '1', b: '2' }]);
  });
});

describe('templates', () => {
  it('finds placeholders once each', () => {
    expect(templatePlaceholders('Fix {{ file }} in {{repo}} and {{file}}')).toEqual(['file', 'repo']);
    expect(templatePlaceholders('none { {x} }')).toEqual([]);
  });
  it('expands by name (case-insensitive), position and input', () => {
    const row = { File: 'a.ts', repo: 'r' };
    expect(expandTemplate('{{file}} {{REPO}} {{1}} {{2}} {{input}}', row).text).toBe('a.ts r a.ts r a.ts');
    expect(expandTemplate('{{input}}', { input: 'x', other: 'y' }).text).toBe('x');
  });
  it('leaves unknown placeholders and reports them', () => {
    const r = expandTemplate('{{nope}} {{9}} {{nope}}', { a: '1' });
    expect(r.text).toBe('{{nope}} {{9}} {{nope}}');
    expect(r.missing).toEqual(['nope', '9']);
  });
  it('does not re-expand inserted values', () => {
    expect(expandTemplate('{{a}}', { a: '{{b}}', b: 'x' }).text).toBe('{{b}}');
  });
});

describe('task builders', () => {
  it('builds tasks from a list of prompts', () => {
    const r = tasksFromPrompts('Fix lint\nWrite tests for the parser module and make sure every branch is covered thoroughly');
    expect(r.errors).toEqual([]);
    expect(r.tasks.map((t) => t.prompt)).toEqual(['Fix lint', 'Write tests for the parser module and make sure every branch is covered thoroughly']);
    expect(r.tasks[1]!.label.length).toBeLessThanOrEqual(60);
    expect(r.tasks[1]!.label.endsWith('…')).toBe(true);
  });
  it('uses prompt and label columns of CSV / JSONL', () => {
    const csv = tasksFromPrompts('label,prompt\nDocs,Write docs\nEmpty,\n');
    expect(csv.tasks).toEqual([{ label: 'Docs', prompt: 'Write docs', vars: { label: 'Docs', prompt: 'Write docs' } }]);
    expect(csv.errors).toEqual(['Item 2 has no prompt.']);
    const jl = tasksFromPrompts('{"task":"Do A","name":"A"}\n{"task":"Do B","id":7}');
    expect(jl.tasks.map((t) => [t.label, t.prompt])).toEqual([['A', 'Do A'], ['7', 'Do B']]);
  });
  it('expands a template per row and reports problems once', () => {
    const r = tasksFromTemplate('Review {{file}} for {{thing}}', 'file,owner\na.ts,ann\nb.ts,bob\n');
    expect(r.tasks.map((t) => t.prompt)).toEqual(['Review a.ts for {{thing}}', 'Review b.ts for {{thing}}']);
    expect(r.errors.filter((e) => e.includes('{{thing}}'))).toHaveLength(1);
    expect(r.placeholders).toEqual(['file', 'thing']);
    expect(r.columns).toEqual(['file', 'owner']);
    expect(r.tasks[0]!.label).toBe('a.ts');
  });
  it('template with plain lines uses {{input}}', () => {
    const r = tasksFromTemplate('Summarise {{input}}', 'x.md\ny.md');
    expect(r.errors).toEqual([]);
    expect(r.tasks.map((t) => t.prompt)).toEqual(['Summarise x.md', 'Summarise y.md']);
  });
  it('flags an empty template and one without placeholders', () => {
    expect(tasksFromTemplate('  ', 'a\nb').errors).toContain('Write a prompt template first.');
    expect(tasksFromTemplate('same for all', 'a\nb').errors.join(' ')).toMatch(/no \{\{placeholder\}\}/);
  });
  it('same task across targets', () => {
    const r = tasksAcrossTargets('Run the tests in {{target}}', [{ label: '/a' }, { label: 'host:/b' }]);
    expect(r.tasks).toEqual([
      { label: '/a', prompt: 'Run the tests in /a', vars: { target: '/a' } },
      { label: 'host:/b', prompt: 'Run the tests in host:/b', vars: { target: 'host:/b' } },
    ]);
    expect(tasksAcrossTargets('', []).errors).toEqual(['Write the task first.', 'Add at least one folder or host.']);
  });
  it('caps at 500 tasks', () => {
    const r = tasksFromPrompts(Array.from({ length: 620 }, (_, i) => `task ${i}`).join('\n'));
    expect(r.tasks).toHaveLength(500);
    expect(r.errors.join(' ')).toMatch(/Only the first 500 of 620/);
  });
  it('shortLabel collapses whitespace', () => {
    expect(shortLabel('a\n  b\tc')).toBe('a b c');
    expect(shortLabel('x'.repeat(100), 10)).toHaveLength(10);
  });
});
