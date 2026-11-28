/* eslint-env jest */
/* global describe, test, expect */
import { JsonArraySplitter } from '../jsonArrayElements';

import { bytesOf, textOf } from './exportTestSupport';

/** Split `text`, fed in pieces of `step` bytes, into its elements' text. */
function split(
  text: string,
  step = text.length,
): { elements: string[]; splitter: JsonArraySplitter } {
  const elements: string[] = [];
  const splitter = new JsonArraySplitter((element) => elements.push(textOf(element)));
  const bytes = bytesOf(text);
  for (let at = 0; at < bytes.length; at += Math.max(1, step)) {
    splitter.push(bytes.subarray(at, at + Math.max(1, step)));
  }
  return { elements, splitter };
}

describe('JsonArraySplitter', () => {
  test('hands over each object of an array, byte for byte', () => {
    const { elements, splitter } = split('[{"a":1},{"b":[1,2,{"c":3}]} , {"d":"x"}]');

    expect(elements).toEqual(['{"a":1}', '{"b":[1,2,{"c":3}]}', '{"d":"x"}']);
    expect(splitter.shape).toBe('array');
    expect(splitter.closed).toBe(true);
  });

  test('is not fooled by brackets, commas and quotes inside strings', () => {
    const tricky = '{"t":"a ] } , [ { \\" \\\\"}';

    expect(split(`[${tricky},${tricky}]`).elements).toEqual([tricky, tricky]);
  });

  test('gives the same elements however the bytes are cut', () => {
    const text = '﻿ [ {"k":"é \\"q\\" ]"} ,\n [1,[2]], "s,]", 12 , true,{"z":{}} ] trailing';
    const whole = split(text).elements;

    expect(whole).toEqual(['{"k":"é \\"q\\" ]"}', '[1,[2]]', '"s,]"', '12 ', 'true', '{"z":{}}']);
    for (const step of [1, 2, 3, 5, 7]) {
      expect(split(text, step).elements).toEqual(whole);
    }
  });

  test('every element parses back to what the array held', () => {
    const values = [{ id: 1, text: 'one, [two]' }, { id: 2, nested: { deep: ['"'] } }, 3, 'four'];

    const { elements } = split(JSON.stringify(values), 4);

    expect(elements.map((element) => JSON.parse(element) as unknown)).toEqual(values);
  });

  test('an empty array has no elements and closes', () => {
    const { elements, splitter } = split(' [ ] ');

    expect(elements).toEqual([]);
    expect(splitter.closed).toBe(true);
  });

  test('says so when the document is not an array', () => {
    const { elements, splitter } = split('{"conversations":[{"a":1}]}');

    expect(elements).toEqual([]);
    expect(splitter.shape).toBe('not_array');
    expect(splitter.closed).toBe(false);
  });

  test('is undecided until something other than blank space arrives', () => {
    expect(split('  \n ').splitter.shape).toBe('pending');
  });

  test('keeps the complete elements of an array that was cut short', () => {
    const { elements, splitter } = split('[{"a":1},{"b":"unfinished', 3);

    expect(elements).toEqual(['{"a":1}']);
    expect(splitter.shape).toBe('array');
    expect(splitter.closed).toBe(false);
  });
});
