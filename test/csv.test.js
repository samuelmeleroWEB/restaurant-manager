import assert from 'node:assert/strict';
import { test } from 'node:test';
import { csvRow } from '../src/utils/csv.js';

test('escapa delimitadores, saltos y texto que una hoja de cálculo podría interpretar como fórmula', () => {
    assert.equal(csvRow(['mesa, "norte"; año', 'dos\r\nlíneas', 1250, null]),
        '"mesa, ""norte""; año","dos\r\nlíneas",1250,""\r\n');
    for (const formula of ['=1+1', '+1', '-1', '@SUM(A1)', '\ttexto', '\rtexto', '\ntexto', ' \t=1', '\uFEFF＝1']) {
        assert.equal(csvRow([formula]), '"\'' + formula + '"\r\n');
    }
});
