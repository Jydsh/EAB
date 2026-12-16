/** chart-runtime.js（从网页版迁出的 SVG 图表渲染）的类型声明。 */
export declare function renderChartBlock(rawCode: string, options?: { partial?: boolean }): string
export declare function isChartSpecCode(code: string): boolean
export declare function chartTypeOf(spec: { type?: unknown }): string
export declare function decodeAnswerEntities(value: unknown): string