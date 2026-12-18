// @ts-nocheck -- executado com "bun test" (tipos de bun:test não instalados)
import { expect, test } from "bun:test";
import { padraoContem } from "./filtro";

test("busca comum vira um padrão 'contém' entre aspas", () => {
  expect(padraoContem("luva nitrílica")).toBe('"%luva nitrílica%"');
});
test("vírgula e parênteses ficam dentro das aspas e não criam condições novas", () => {
  expect(padraoContem("x,status.eq.desligado")).toBe('"%x,status.eq.desligado%"');
  expect(padraoContem("a),or(id.not.is.null")).toBe('"%a),or(id.not.is.null%"');
});
test("aspas, barra invertida e curingas não saem do valor nem ampliam a busca", () => {
  const p = padraoContem('a"%,nome.ilike.*\\_');
  expect(p.slice(2, -2)).not.toMatch(/["\\%_*]/);
  expect(p.startsWith('"%') && p.endsWith('%"')).toBe(true);
});
