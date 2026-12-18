/**
 * Texto de busca seguro para um filtro `.or()` do PostgREST: o valor vai entre aspas, e os
 * caracteres que têm significado na sintaxe do filtro ou do padrão (aspas, barra invertida,
 * curingas % _ *) viram espaço. O que o usuário digita só pode restringir a busca "contém".
 */
export function padraoContem(texto: string): string {
  return `"%${texto.replace(/["\\%_*]/g, " ").trim()}%"`;
}
