/* 由 .eab-dev/make-chart-runtime.mjs 生成，不要手改；改源请改 packages/server/public/chat.js 后重跑。 */
;(function () {
'use strict'
/**
 * 气泡内图表：从 packages/server/public/chat.js 的 renderChartBlock 段迁出（227–1207 行）。
 * 只拼 SVG 字符串，不碰 DOM、不引外部图表库；renderChartBlock 返回 HTML 片段，
 * 桌面端交给 dangerouslySetInnerHTML 渲染，所有可见文本都过 esc()。
 */
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  })
}

function decodeAnswerEntities(value) {
  return String(value ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

const CHART_COLORS = ['#4e79e6', '#36b37e', '#f5a623', '#e05252', '#8e6bd8', '#2ab7ca', '#d97706', '#6b7280', '#0ea5e9', '#a3a329']

/** 中文标签在 SVG 里不会自动换行，截断比溢出更安全；完整值放在 title 里。 */
function chartShort(value, max = 12) {
  const chars = Array.from(String(value ?? ''))
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('')
}

function chartNumberText(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return ''
  if (Math.abs(number) >= 10_000) return `${Math.round(number / 10_000 * 100) / 100}万`
  return String(Math.round(number * 100) / 100)
}

/**
 * 图表类型唯一入口。这里的 id 必须与 @eab/domain 的 CHART_CATALOG 一一对应，
 * 新增一种图表时先改目录，再在这里补别名和 renderer。
 */
const CHART_TYPE_ALIASES = {
  pie: ['pie', '饼图', '占比图'],
  doughnut: ['doughnut', 'donut', 'ring', '环形图', '甜甜圈图', '圆环图'],
  bar: ['bar', 'column', 'verticalbar', '柱状图', '纵向柱状图', '柱形图'],
  horizontalBar: ['horizontalbar', 'horizontal-bar', 'hbar', 'barh', '条形图', '横向柱状图', '横向条形图'],
  line: ['line', 'trend', '折线图', '趋势图', '双轴折线图'],
  area: ['area', '面积图', '面积折线图'],
  scatter: ['scatter', 'point', '散点图', '点图'],
  radar: ['radar', 'spider', '雷达图', '蜘蛛图'],
  polarArea: ['polararea', 'polar-area', 'polar', '极坐标面积图', '极坐标图', '南丁格尔极区图'],
  bubble: ['bubble', '气泡图', '气泡散点图'],
  stackedBar: ['stackedbar', 'stacked-bar', 'stack', '堆叠柱状图', '堆叠柱'],
  groupedBar: ['groupedbar', 'grouped-bar', 'grouped', '分组柱状图', '分组柱', '簇状柱状图'],
  rose: ['rose', 'nightingale', '南丁格尔玫瑰图', '玫瑰图', '玫瑰'],
  gauge: ['gauge', '仪表盘', '仪表图', '进度仪表'],
  funnel: ['funnel', '漏斗图', '转化漏斗'],
  heatmap: ['heatmap', 'heat-map', '热力图', '热图'],
  waterfall: ['waterfall', '瀑布图', '瀑布'],
}
const CHART_TYPE_MAP = new Map(Object.entries(CHART_TYPE_ALIASES).flatMap(([type, aliases]) =>
  aliases.map((alias) => [alias.toLowerCase(), type])))
const CHART_TYPE_COUNT = Object.keys(CHART_TYPE_ALIASES).length

function chartTypeOf(spec) {
  const raw = String(spec?.type ?? '').trim().toLowerCase()
  return CHART_TYPE_MAP.get(raw) || ''
}

/** 支持三种数据写法：数字、[标签, 数值]、{label, value}。 */
function chartValueItem(item) {
  if (typeof item === 'number' || typeof item === 'string') {
    const value = Number(item)
    return Number.isFinite(value) ? { label: null, value } : null
  }
  if (Array.isArray(item)) {
    const value = Number(item[1])
    return Number.isFinite(value) ? { label: String(item[0] ?? '').trim() || null, value } : null
  }
  if (item && typeof item === 'object') {
    const value = Number(item.value ?? item.y)
    return Number.isFinite(value) ? { label: String(item.label ?? item.name ?? item.x ?? '').trim() || null, value } : null
  }
  return null
}

/**
 * 归一化图表配置：
 * - 单系列：data = [3, 5] 或 [{label,value}]
 * - 多系列：categories + series: [{name, data:[...], axis?}]
 */
function chartModelOf(spec, type) {
  const categoriesRaw = Array.isArray(spec.categories) ? spec.categories : Array.isArray(spec.labels) ? spec.labels : []
  const rawSeries = Array.isArray(spec.series) && spec.series.length > 0 ? spec.series : null
  const series = []
  const fallbackLabels = []
  if (rawSeries) {
    rawSeries.slice(0, 6).forEach((entry, index) => {
      const raw = Array.isArray(entry?.data) ? entry.data : Array.isArray(entry?.values) ? entry.values : []
      const parsed = raw.map(chartValueItem)
      if (!fallbackLabels.length) {
        parsed.forEach((item) => { if (item?.label) fallbackLabels.push(item.label) })
      }
      series.push({
        name: String(entry?.name ?? entry?.label ?? `系列${index + 1}`).trim().slice(0, 24) || `系列${index + 1}`,
        values: parsed.map((item) => item?.value ?? null),
        axis: String(entry?.axis ?? '').toLowerCase() === 'right' ? 'right' : 'left',
      })
    })
  } else {
    const parsed = (Array.isArray(spec.data) ? spec.data : []).map(chartValueItem)
    parsed.forEach((item) => { fallbackLabels.push(item?.label ?? '') })
    series.push({ name: '数值', values: parsed.map((item) => item?.value ?? null), axis: 'left' })
  }
  const count = Math.max(categoriesRaw.length, ...series.map((item) => item.values.length), 0)
  if (!count) return null
  const categories = Array.from({ length: count }, (_, index) => {
    const raw = categoriesRaw[index]
    return String(raw ?? fallbackLabels[index] ?? `第 ${index + 1} 项`).trim() || `第 ${index + 1} 项`
  })
  for (const item of series) {
    while (item.values.length < count) item.values.push(null)
  }
  if (!series.some((item) => item.values.some((value) => Number.isFinite(value)))) return null
  return {
    type,
    categories,
    series,
    stacked: spec.stacked === true || spec.stacked === 'true' || spec.stacked === 'stacked' || /堆叠|stack/.test(String(spec.type ?? '').toLowerCase()),
    unit: String(spec.unit ?? '').trim().slice(0, 10),
    unitRight: String(spec.unitRight ?? '').trim().slice(0, 10),
    title: String(spec.title ?? '数据分析').trim().slice(0, 60) || '数据分析',
  }
}

function chartPointsOf(model) {
  const series = model?.series?.[0]
  if (!series) return []
  return model.categories
    .map((label, index) => ({ label, value: Number(series.values[index]) }))
    .filter((point) => Number.isFinite(point.value))
}

function chartPieArc(cx, cy, radius, start, end) {
  return [`M ${cx} ${cy}`, `L ${cx + radius * Math.cos(start)} ${cy + radius * Math.sin(start)}`,
    `A ${radius} ${radius} 0 ${end - start > Math.PI ? 1 : 0} 1 ${cx + radius * Math.cos(end)} ${cy + radius * Math.sin(end)}`,
    'Z'].join(' ')
}

function renderPieChart(points, unit) {
  const positive = points.filter((point) => point.value > 0)
  if (positive.length === 0) return ''
  const total = positive.reduce((sum, point) => sum + point.value, 0)
  if (!total) return ''
  let angle = -Math.PI / 2
  const slices = positive.map((point, index) => {
    const share = point.value / total
    const end = angle + share * Math.PI * 2
    const path = share >= 0.999
      ? ''
      : `<path d="${chartPieArc(110, 110, 86, angle, end)}" fill="${CHART_COLORS[index % CHART_COLORS.length]}"><title>${esc(point.label)} ${chartNumberText(point.value)}${unit ? ` ${esc(unit)}` : ''}（${(share * 100).toFixed(1)}%）</title></path>`
    angle = end
    return path || `<circle cx="110" cy="110" r="86" fill="${CHART_COLORS[index % CHART_COLORS.length]}"><title>${esc(point.label)} 100%</title></circle>`
  })
  const legend = positive.map((point, index) => {
    const pct = (point.value / total * 100).toFixed(1)
    return `<li><span class="answer-chart-dot" style="background:${CHART_COLORS[index % CHART_COLORS.length]}"></span>` +
      `<span class="answer-chart-label" title="${esc(point.label)}">${esc(chartShort(point.label, 14))}</span>` +
      `<strong>${chartNumberText(point.value)}${unit ? ` ${esc(unit)}` : ''}</strong><em>${pct}%</em></li>`
  }).join('')
  return `<div class="answer-chart-pie"><svg viewBox="0 0 220 220" role="img" aria-label="饼图">${slices.join('')}</svg><ul class="answer-chart-legend">${legend}</ul></div>`
}

function chartDonutArcPath(cx, cy, inner, outer, start, end) {
  return `M ${cx + outer * Math.cos(start)} ${cy + outer * Math.sin(start)} ` +
    `A ${outer} ${outer} 0 ${end - start > Math.PI ? 1 : 0} 1 ${cx + outer * Math.cos(end)} ${cy + outer * Math.sin(end)} ` +
    `L ${cx + inner * Math.cos(end)} ${cy + inner * Math.sin(end)} ` +
    `A ${inner} ${inner} 0 ${end - start > Math.PI ? 1 : 0} 0 ${cx + inner * Math.cos(start)} ${cy + inner * Math.sin(start)} Z`
}

/** 环形图与饼图共用一份数据与图例，只是挖空圆心并显示合计。 */
function renderDonutChart(points, unit) {
  const positive = points.filter((point) => point.value > 0)
  if (positive.length === 0) return ''
  const total = positive.reduce((sum, point) => sum + point.value, 0)
  if (!total) return ''
  const cx = 110
  const cy = 110
  const inner = 50
  const outer = 86
  let angle = -Math.PI / 2
  const slices = positive.map((point, index) => {
    const share = point.value / total
    const end = angle + share * Math.PI * 2
    const color = CHART_COLORS[index % CHART_COLORS.length]
    const title = `${esc(point.label)} ${chartNumberText(point.value)}${unit ? ` ${esc(unit)}` : ''}（${(share * 100).toFixed(1)}%）`
    const path = share >= 0.999
      ? `<circle cx="${cx}" cy="${cy}" r="${(inner + outer) / 2}" fill="none" stroke="${color}" stroke-width="${outer - inner}"><title>${title} 100%</title></circle>`
      : `<path d="${chartDonutArcPath(cx, cy, inner, outer, angle, end)}" fill="${color}"><title>${title}</title></path>`
    angle = end
    return path
  }).join('')
  const legend = positive.map((point, index) => {
    const pct = (point.value / total * 100).toFixed(1)
    return `<li><span class="answer-chart-dot" style="background:${CHART_COLORS[index % CHART_COLORS.length]}"></span>` +
      `<span class="answer-chart-label" title="${esc(point.label)}">${esc(chartShort(point.label, 14))}</span>` +
      `<strong>${chartNumberText(point.value)}${unit ? ` ${esc(unit)}` : ''}</strong><em>${pct}%</em></li>`
  }).join('')
  return `<div class="answer-chart-pie"><svg viewBox="0 0 220 220" role="img" aria-label="环形图">${slices}` +
    `<text class="answer-chart-donut-total" x="${cx}" y="${cy - 2}" text-anchor="middle">${chartNumberText(total)}${unit ? ` ${esc(unit)}` : ''}</text>` +
    `<text class="answer-chart-donut-caption" x="${cx}" y="${cy + 15}" text-anchor="middle">合计</text></svg>` +
    `<ul class="answer-chart-legend">${legend}</ul></div>`
}

function chartLegendHtml(model) {
  if (model.series.length < 2) return ''
  const mixedAxis = model.series.some((item) => item.axis === 'right')
  const entries = model.series.map((item, index) => {
    const right = item.axis === 'right'
    return `<li><span class="answer-chart-dot" style="background:${CHART_COLORS[index % CHART_COLORS.length]}"></span>` +
      `<span class="answer-chart-label">${esc(item.name)}</span>${mixedAxis ? `<em>${right ? '右轴' : '左轴'}</em>` : ''}</li>`
  }).join('')
  return `<ul class="answer-chart-series">${entries}</ul>`
}

function renderBarChart(model) {
  const width = 640
  const labelWidth = 116
  const valueWidth = 84
  const top = 10
  const plotWidth = width - labelWidth - valueWidth - 20
  const categoryCount = model.categories.length
  const seriesCount = model.series.length
  const stacked = model.stacked && seriesCount > 1 && model.series.every((item) => item.values.every((value) => value === null || value >= 0))
  const rowHeight = stacked ? 36 : seriesCount === 1 ? 32 : 24 + seriesCount * 10
  const height = top + categoryCount * rowHeight + 10
  const totals = model.categories.map((_, index) =>
    model.series.reduce((sum, item) => sum + (Number(item.values[index]) || 0), 0))
  const max = Math.max(...(stacked ? totals : model.series.flatMap((item) => item.values.map((value) => value ?? 0))), 0)
  const min = stacked ? 0 : Math.min(...model.series.flatMap((item) => item.values.map((value) => value ?? 0)), 0)
  const span = max - min || 1
  const zeroX = labelWidth + ((0 - min) / span) * plotWidth
  const rows = model.categories.map((label, index) => {
    const y = top + index * rowHeight
    const axisLabel = `<text class="answer-chart-axis-label" x="8" y="${y + rowHeight / 2 + 4}">${esc(chartShort(label, 10))}</text>` +
      `<rect x="${labelWidth}" y="${y + 5}" width="${plotWidth}" height="${rowHeight - 10}" rx="4" class="answer-chart-row"></rect>`
    if (stacked) {
      let cursorX = zeroX
      const segments = model.series.map((item, seriesIndex) => {
        const value = Number(item.values[index]) || 0
        if (value <= 0) return ''
        const segmentWidth = (value / span) * plotWidth
        const x = cursorX
        cursorX += segmentWidth
        return `<rect x="${x}" y="${y + 9}" width="${Math.max(1, segmentWidth)}" height="${rowHeight - 18}" fill="${CHART_COLORS[seriesIndex % CHART_COLORS.length]}">` +
          `<title>${esc(label)} · ${esc(item.name)} ${chartNumberText(value)}${model.unit ? ` ${esc(model.unit)}` : ''}</title></rect>`
      }).join('')
      const total = totals[index]
      return `<g>${axisLabel}${segments}<text class="answer-chart-value" x="${zeroX + (total / span) * plotWidth + 6}" y="${y + 22}">${chartNumberText(total)}</text></g>`
    }
    if (seriesCount === 1) {
      const value = Number(model.series[0].values[index]) || 0
      const valueX = labelWidth + ((value - min) / span) * plotWidth
      const x = Math.min(zeroX, valueX)
      const barWidth = Math.max(1, Math.abs(valueX - zeroX))
      const textX = value < 0 ? x - 6 : x + barWidth + 6
      return `<g><title>${esc(label)} ${chartNumberText(value)}${model.unit ? ` ${esc(model.unit)}` : ''}</title>${axisLabel}` +
        `<rect x="${x}" y="${y + 9}" width="${barWidth}" height="${rowHeight - 18}" rx="4" fill="${CHART_COLORS[index % CHART_COLORS.length]}"></rect>` +
        `<text class="answer-chart-value" x="${textX}" y="${y + 22}" text-anchor="${value < 0 ? 'end' : 'start'}">${chartNumberText(value)}</text></g>`
    }
    const bandTop = y + 7
    const bandHeight = rowHeight - 14
    const gap = 4
    const barHeight = Math.max(3, (bandHeight - gap * (seriesCount - 1)) / seriesCount)
    const bars = model.series.map((item, seriesIndex) => {
      const value = Number(item.values[index]) || 0
      const valueX = labelWidth + ((value - min) / span) * plotWidth
      const x = Math.min(zeroX, valueX)
      const barWidth = Math.max(1, Math.abs(valueX - zeroX))
      const barY = bandTop + seriesIndex * (barHeight + gap)
      const valueLabel = seriesCount <= 2
        ? `<text class="answer-chart-value" x="${value < 0 ? x - 5 : zeroX + barWidth + 5}" y="${barY + barHeight / 2 + 4}" text-anchor="${value < 0 ? 'end' : 'start'}">${chartNumberText(value)}</text>`
        : ''
      return `<rect x="${x}" y="${barY}" width="${barWidth}" height="${barHeight}" rx="3" fill="${CHART_COLORS[seriesIndex % CHART_COLORS.length]}">` +
        `<title>${esc(label)} · ${esc(item.name)} ${chartNumberText(value)}${model.unit ? ` ${esc(model.unit)}` : ''}</title></rect>${valueLabel}`
    }).join('')
    return `<g>${axisLabel}${bars}</g>`
  }).join('')
  const kind = stacked ? '堆叠柱状图' : seriesCount > 1 ? '分组柱状图' : '柱状图'
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${kind}" preserveAspectRatio="xMinYMid meet">${rows}</svg>`
}

function chartDomain(seriesList) {
  const values = seriesList.flatMap((item) => item.values.filter((value) => value !== null && Number.isFinite(value)))
  if (values.length === 0) return null
  let min = Math.min(...values)
  let max = Math.max(...values)
  if (min === max) {
    min -= 1
    max += 1
  }
  const pad = (max - min) * 0.12
  return { min: min - pad, max: max + pad }
}

function renderLineChart(model, options = {}) {
  const width = 640
  const height = 244
  const leftSeries = model.series.filter((item) => item.axis !== 'right')
  const rightSeries = model.series.filter((item) => item.axis === 'right')
  const hasRight = rightSeries.length > 0
  const leftDomain = chartDomain(leftSeries.length ? leftSeries : rightSeries)
  const rightDomain = hasRight ? chartDomain(rightSeries) : null
  if (!leftDomain) return ''
  const padding = { left: 54, right: hasRight ? 58 : 20, top: 16, bottom: 34 }
  const plotWidth = width - padding.left - padding.right
  const plotHeight = height - padding.top - padding.bottom
  const xAt = (index) => padding.left + (model.categories.length <= 1 ? plotWidth / 2 : (index / (model.categories.length - 1)) * plotWidth)
  const yAt = (value, axis) => {
    const domain = axis === 'right' && rightDomain ? rightDomain : leftDomain
    return padding.top + ((domain.max - value) / (domain.max - domain.min)) * plotHeight
  }
  const grid = [0, 1, 2, 3].map((tick) => {
    const y = padding.top + (tick / 3) * plotHeight
    const value = leftDomain.max - (tick / 3) * (leftDomain.max - leftDomain.min)
    return `<line x1="${padding.left}" y1="${y}" x2="${width - padding.right}" y2="${y}" class="answer-chart-grid"></line>` +
      `<text class="answer-chart-axis-value" x="${padding.left - 8}" y="${y + 4}" text-anchor="end">${chartNumberText(value)}</text>` +
      (rightDomain
        ? `<text class="answer-chart-axis-value" x="${width - padding.right + 8}" y="${y + 4}" text-anchor="start">${chartNumberText(rightDomain.max - (tick / 3) * (rightDomain.max - rightDomain.min))}</text>`
        : '')
  }).join('')
  const xLabels = model.categories.map((label, index) => {
    const step = Math.max(1, Math.ceil(model.categories.length / 7))
    if (index % step !== 0 && index !== model.categories.length - 1) return ''
    return `<text class="answer-chart-axis-label" x="${xAt(index)}" y="${height - 10}" text-anchor="middle">${esc(chartShort(label, 8))}</text>`
  }).join('')
  const areas = options.area ? model.series.map((item, seriesIndex) => {
    const color = CHART_COLORS[seriesIndex % CHART_COLORS.length]
    const domain = item.axis === 'right' && rightDomain ? rightDomain : leftDomain
    const baseY = yAt(Math.max(domain.min, Math.min(domain.max, 0)), item.axis)
    const shapes = []
    let run = []
    const flush = () => {
      if (run.length > 1) {
        shapes.push(`<path d="M ${run[0].split(',')[0]} ${baseY} L ${run.join(' L ')} L ${run[run.length - 1].split(',')[0]} ${baseY} Z" fill="${color}" fill-opacity="0.16"></path>`)
      }
      run = []
    }
    item.values.forEach((value, index) => {
      if (value === null || !Number.isFinite(value)) {
        flush()
        return
      }
      run.push(`${xAt(index).toFixed(1)},${yAt(value, item.axis).toFixed(1)}`)
    })
    flush()
    return shapes.join('')
  }).join('') : ''
  const lines = model.series.map((item, seriesIndex) => {
    const color = CHART_COLORS[seriesIndex % CHART_COLORS.length]
    const segments = []
    let points = []
    const flush = () => {
      if (points.length > 1) segments.push(`<polyline points="${points.join(' ')}" fill="none" stroke="${color}" stroke-width="2.4" stroke-linejoin="round"></polyline>`)
      points = []
    }
    item.values.forEach((value, index) => {
      if (value === null || !Number.isFinite(value)) {
        flush()
        return
      }
      points.push(`${xAt(index)},${yAt(value, item.axis)}`)
    })
    flush()
    const dots = item.values.map((value, index) => value === null || !Number.isFinite(value) ? '' :
      `<circle cx="${xAt(index)}" cy="${yAt(value, item.axis)}" r="3.5" fill="${color}"><title>${esc(model.categories[index])} · ${esc(item.name)} ${chartNumberText(value)}${(item.axis === 'right' ? model.unitRight : model.unit) ? ` ${esc(item.axis === 'right' ? model.unitRight : model.unit)}` : ''}</title></circle>`).join('')
    return segments.join('') + dots
  }).join('')
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${options.area ? '面积图' : '折线图'}" preserveAspectRatio="xMinYMid meet">${grid}${areas}${lines}${xLabels}</svg>`
}

function chartNumericDomain(values, padRatio = 0.1) {
  const numbers = values.filter((value) => Number.isFinite(value))
  if (!numbers.length) return null
  let min = Math.min(...numbers)
  let max = Math.max(...numbers)
  if (min === max) {
    min -= 1
    max += 1
  }
  const pad = (max - min) * padRatio
  return { min: min >= 0 ? Math.max(0, min - pad) : min - pad, max: max + pad }
}

function chartScatterPoint(item, fallbackX) {
  if (typeof item === 'number') {
    return Number.isFinite(item) ? { x: fallbackX, y: item, label: '', indexed: true } : null
  }
  if (Array.isArray(item)) {
    const x = Number(item[0])
    const y = Number(item[1])
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    return { x, y, label: String(item[2] ?? '').trim(), indexed: false }
  }
  if (item && typeof item === 'object') {
    const x = Number(item.x ?? fallbackX)
    const y = Number(item.y ?? item.value ?? item.v)
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    return { x, y, label: String(item.label ?? item.name ?? '').trim(), indexed: item.x === undefined }
  }
  return null
}

function chartScatterModelOf(spec) {
  const rawSeries = Array.isArray(spec.series) && spec.series.length
    ? spec.series
    : [{ name: '数据点', data: Array.isArray(spec.data) ? spec.data : Array.isArray(spec.values) ? spec.values : [] }]
  const series = []
  rawSeries.slice(0, 6).forEach((entry, seriesIndex) => {
    const raw = Array.isArray(entry?.data) ? entry.data : Array.isArray(entry?.values) ? entry.values : []
    const points = raw.map((item, index) => chartScatterPoint(item, index + 1)).filter(Boolean)
    if (!points.length) return
    series.push({
      name: String(entry?.name ?? entry?.label ?? `系列${seriesIndex + 1}`).trim().slice(0, 24) || `系列${seriesIndex + 1}`,
      points,
    })
  })
  if (!series.length) return null
  const indexed = series.some((item) => item.points.some((point) => point.indexed))
  const unit = String(spec.unit ?? '').trim().slice(0, 10)
  return {
    type: 'scatter',
    series,
    indexed,
    xLabel: String(spec.xLabel ?? spec.xAxis ?? (indexed ? '条序' : 'X')).trim().slice(0, 20) || 'X',
    yLabel: String(spec.yLabel ?? spec.yAxis ?? (unit ? `数值（${unit}）` : 'Y')).trim().slice(0, 20) || 'Y',
    title: String(spec.title ?? '数据分析').trim().slice(0, 60) || '数据分析',
  }
}

function renderScatterChart(model) {
  const width = 640
  const height = 260
  const padding = { left: 58, right: 26, top: 20, bottom: 44 }
  const plotWidth = width - padding.left - padding.right
  const plotHeight = height - padding.top - padding.bottom
  const xDomain = chartNumericDomain(model.series.flatMap((item) => item.points.map((point) => point.x)), model.indexed ? 0 : 0.1)
  const yDomain = chartNumericDomain(model.series.flatMap((item) => item.points.map((point) => point.y)))
  if (!xDomain || !yDomain) return ''
  const xAt = (value) => padding.left + ((value - xDomain.min) / (xDomain.max - xDomain.min)) * plotWidth
  const yAt = (value) => padding.top + ((yDomain.max - value) / (yDomain.max - yDomain.min)) * plotHeight
  const xTickText = (value) => model.indexed ? String(Math.round(value)) : chartNumberText(value)
  const ticks = [0, 1, 2, 3, 4]
  const grid = ticks.map((tick) => {
    const x = padding.left + (tick / 4) * plotWidth
    const y = padding.top + (tick / 4) * plotHeight
    const xValue = xDomain.min + (tick / 4) * (xDomain.max - xDomain.min)
    const yValue = yDomain.max - (tick / 4) * (yDomain.max - yDomain.min)
    return `<line x1="${x}" y1="${padding.top}" x2="${x}" y2="${height - padding.bottom}" class="answer-chart-grid"></line>` +
      `<text class="answer-chart-axis-value" x="${x}" y="${height - padding.bottom + 18}" text-anchor="middle">${xTickText(xValue)}</text>` +
      `<line x1="${padding.left}" y1="${y}" x2="${width - padding.right}" y2="${y}" class="answer-chart-grid"></line>` +
      `<text class="answer-chart-axis-value" x="${padding.left - 8}" y="${y + 4}" text-anchor="end">${chartNumberText(yValue)}</text>`
  }).join('')
  const dots = model.series.map((item, seriesIndex) => {
    const color = CHART_COLORS[seriesIndex % CHART_COLORS.length]
    return item.points.map((point) => {
      const tip = [point.label, `${model.xLabel} ${chartNumberText(point.x)}`, `${model.yLabel} ${chartNumberText(point.y)}`]
        .filter(Boolean).join(' · ')
      return `<circle cx="${xAt(point.x)}" cy="${yAt(point.y)}" r="4.6" fill="${color}" fill-opacity="0.88" stroke="#ffffff" stroke-width="1.2"><title>${esc(tip)}</title></circle>`
    }).join('')
  }).join('')
  const axisTitles =
    `<text class="answer-chart-axis-label" x="${padding.left + plotWidth / 2}" y="${height - 8}" text-anchor="middle">${esc(chartShort(model.xLabel, 18))}</text>` +
    `<text class="answer-chart-axis-label" x="14" y="${padding.top + plotHeight / 2}" text-anchor="middle" transform="rotate(-90 14 ${padding.top + plotHeight / 2})">${esc(chartShort(model.yLabel, 18))}</text>`
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="散点图" preserveAspectRatio="xMinYMid meet">${grid}${axisTitles}${dots}</svg>`
}

function chartRadarModelOf(spec) {
  const indicators = Array.isArray(spec.indicators) ? spec.indicators : []
  const categoriesRaw = Array.isArray(spec.categories) ? spec.categories : Array.isArray(spec.labels) ? spec.labels : []
  const labels = indicators.length
    ? indicators.map((item, index) => String(item?.name ?? item?.label ?? item ?? `指标${index + 1}`).trim() || `指标${index + 1}`)
    : categoriesRaw.map((item, index) => String(item ?? `指标${index + 1}`).trim() || `指标${index + 1}`)
  const rawSeries = Array.isArray(spec.series) && spec.series.length
    ? spec.series
    : [{ name: spec.name ?? '数值', data: Array.isArray(spec.data) ? spec.data : Array.isArray(spec.values) ? spec.values : [] }]
  const series = []
  rawSeries.slice(0, 6).forEach((entry, index) => {
    const raw = Array.isArray(entry?.data) ? entry.data : Array.isArray(entry?.values) ? entry.values : []
    const values = raw.map((value) => {
      const number = Number(value && typeof value === 'object' ? value.value ?? value.y : value)
      return Number.isFinite(number) ? number : null
    })
    if (!values.some((value) => value !== null)) return
    series.push({
      name: String(entry?.name ?? entry?.label ?? `系列${index + 1}`).trim().slice(0, 24) || `系列${index + 1}`,
      values,
    })
  })
  if (labels.length < 3 || !series.length) return null
  const count = Math.min(labels.length, 10)
  const axisMax = Array.from({ length: count }, (_, index) => {
    const declared = Number(indicators[index]?.max ?? indicators[index]?.maxValue)
    if (Number.isFinite(declared) && declared > 0) return declared
    const observed = Math.max(0, ...series.map((item) => Number(item.values[index] ?? 0)))
    return observed > 0 ? observed : 1
  })
  series.forEach((item) => {
    item.values = Array.from({ length: count }, (_, index) =>
      Math.max(0, Math.min(1, Number(item.values[index] ?? 0) / axisMax[index])))
  })
  return {
    type: 'radar',
    labels: labels.slice(0, count),
    series,
    unit: String(spec.unit ?? '').trim().slice(0, 10),
    title: String(spec.title ?? '数据分析').trim().slice(0, 60) || '数据分析',
  }
}

function renderRadarChart(model) {
  const width = 640
  const height = 300
  const cx = 320
  const cy = 146
  const radius = 98
  const count = model.labels.length
  const pointAt = (fraction, index) => {
    const angle = -Math.PI / 2 + (index / count) * Math.PI * 2
    return [cx + Math.cos(angle) * radius * fraction, cy + Math.sin(angle) * radius * fraction]
  }
  const rings = [0.25, 0.5, 0.75, 1].map((fraction) => {
    const points = Array.from({ length: count }, (_, index) => pointAt(fraction, index).map((value) => value.toFixed(1)).join(',')).join(' ')
    return `<polygon points="${points}" fill="none" class="answer-chart-grid"></polygon>`
  }).join('')
  const axes = model.labels.map((label, index) => {
    const [x, y] = pointAt(1, index)
    const labelRadius = radius + 18
    const angle = -Math.PI / 2 + (index / count) * Math.PI * 2
    const labelX = cx + Math.cos(angle) * labelRadius
    const labelY = cy + Math.sin(angle) * labelRadius
    const anchor = Math.cos(angle) > 0.3 ? 'start' : Math.cos(angle) < -0.3 ? 'end' : 'middle'
    return `<line x1="${cx}" y1="${cy}" x2="${x}" y2="${y}" class="answer-chart-grid"></line>` +
      `<text class="answer-chart-axis-label" x="${labelX}" y="${labelY + 4}" text-anchor="${anchor}">${esc(chartShort(label, 10))}</text>`
  }).join('')
  const shapes = model.series.map((item, seriesIndex) => {
    const color = CHART_COLORS[seriesIndex % CHART_COLORS.length]
    const points = item.values.map((value, index) => pointAt(Math.max(0.04, value), index).map((point) => point.toFixed(1)).join(','))
    return `<polygon points="${points.join(' ')}" fill="${color}" fill-opacity="0.1" stroke="${color}" stroke-width="2.2" stroke-linejoin="round"></polygon>` +
      item.values.map((value, index) => {
        const [x, y] = pointAt(Math.max(0.04, value), index)
        return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.2" fill="${color}"><title>${esc(model.labels[index])} · ${esc(item.name)} ${(value * 100).toFixed(0)}%</title></circle>`
      }).join('')
  }).join('')
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="雷达图" preserveAspectRatio="xMinYMid meet">${rings}${axes}${shapes}</svg>`
}

/** 纵向柱：单系列、分组、堆叠共用一个坐标系，保证 17 种里柱状家族不是同一张图换个名字。 */
function chartColumnDomain(model) {
  const values = model.stacked && model.series.length > 1
    ? model.categories.map((_, index) => model.series.reduce((sum, item) => sum + Math.max(0, Number(item.values[index]) || 0), 0))
    : model.series.flatMap((item) => item.values.map((value) => Number(value) || 0))
  const max = Math.max(0, ...values)
  const min = Math.min(0, ...values)
  if (max === min) return { min: 0, max: 1 }
  return { min, max }
}

function renderColumnChart(model, mode = 'grouped') {
  const width = 640
  const height = 288
  const padding = { left: 50, right: 18, top: 18, bottom: 48 }
  const plotWidth = width - padding.left - padding.right
  const plotHeight = height - padding.top - padding.bottom
  const stacked = mode === 'stacked' && model.series.length > 1 &&
    model.series.every((item) => item.values.every((value) => value === null || Number(value) >= 0))
  const domain = chartColumnDomain({ ...model, stacked })
  const yAt = (value) => padding.top + ((domain.max - value) / (domain.max - domain.min)) * plotHeight
  const ticks = [0, 1, 2, 3]
  const grid = ticks.map((tick) => {
    const y = padding.top + (tick / 3) * plotHeight
    const value = domain.max - (tick / 3) * (domain.max - domain.min)
    return `<line x1="${padding.left}" y1="${y}" x2="${width - padding.right}" y2="${y}" class="answer-chart-grid"></line>` +
      `<text class="answer-chart-axis-value" x="${padding.left - 8}" y="${y + 4}" text-anchor="end">${chartNumberText(value)}</text>`
  }).join('')
  const count = model.categories.length
  const band = plotWidth / Math.max(1, count)
  const bandInner = band * 0.7
  const seriesCount = model.series.length
  const slot = bandInner / Math.max(1, seriesCount)
  const barWidth = stacked ? band * 0.5 : Math.max(2, slot * 0.78)
  const categories = model.categories.map((label, index) => {
    const step = Math.max(1, Math.ceil(count / 8))
    if (index % step !== 0 && index !== count - 1) return ''
    return `<text class="answer-chart-axis-label" x="${padding.left + band * (index + 0.5)}" y="${height - 12}" text-anchor="middle">${esc(chartShort(label, 7))}</text>`
  }).join('')
  const bars = model.categories.map((label, index) => {
    const center = padding.left + band * (index + 0.5)
    const zeroY = yAt(Math.max(domain.min, Math.min(domain.max, 0)))
    if (stacked) {
      let cursor = 0
      const segments = model.series.map((item, seriesIndex) => {
        const value = Number(item.values[index]) || 0
        if (value <= 0) return ''
        const yTop = yAt(cursor + value)
        const yBottom = yAt(cursor)
        cursor += value
        return `<rect x="${center - barWidth / 2}" y="${yTop}" width="${barWidth}" height="${Math.max(1, yBottom - yTop)}" fill="${CHART_COLORS[seriesIndex % CHART_COLORS.length]}">` +
          `<title>${esc(label)} · ${esc(item.name)} ${chartNumberText(value)}${model.unit ? ` ${esc(model.unit)}` : ''}</title></rect>`
      }).join('')
      const total = Number(model.series.reduce((sum, item) => sum + (Number(item.values[index]) || 0), 0))
      const valueText = count <= 8
        ? `<text class="answer-chart-value" x="${center}" y="${yAt(total) - 6}" text-anchor="middle">${chartNumberText(total)}</text>`
        : ''
      return `<g>${segments}${valueText}</g>`
    }
    const groupWidth = seriesCount > 1 ? slot : barWidth
    return model.series.map((item, seriesIndex) => {
      const value = Number(item.values[index]) || 0
      const x = seriesCount > 1
        ? padding.left + band * index + (band - bandInner) / 2 + slot * seriesIndex + (slot - barWidth) / 2
        : center - barWidth / 2
      const y = Math.min(yAt(value), zeroY)
      const heightValue = Math.max(1, Math.abs(yAt(value) - zeroY))
      const valueText = seriesCount === 1 && count <= 8
        ? `<text class="answer-chart-value" x="${x + barWidth / 2}" y="${value >= 0 ? y - 6 : y + heightValue + 14}" text-anchor="middle">${chartNumberText(value)}</text>`
        : ''
      return `<rect x="${x}" y="${y}" width="${barWidth}" height="${heightValue}" rx="4" fill="${CHART_COLORS[seriesIndex % CHART_COLORS.length]}">` +
        `<title>${esc(label)} · ${esc(item.name)} ${chartNumberText(value)}${model.unit ? ` ${esc(model.unit)}` : ''}</title></rect>${valueText}`
    }).join('')
  }).join('')
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${stacked ? '堆叠柱状图' : seriesCount > 1 ? '分组柱状图' : '柱状图'}" preserveAspectRatio="xMinYMid meet">${grid}${bars}${categories}</svg>`
}

/** 极坐标面积图：等角度，半径按 sqrt(值) 开方，面积才与数值成正比。 */
function renderPolarAreaChart(points, unit) {
  const positive = points.filter((point) => point.value > 0)
  if (!positive.length) return ''
  const total = positive.reduce((sum, point) => sum + point.value, 0)
  const max = Math.max(...positive.map((point) => point.value))
  const cx = 130
  const cy = 126
  const outer = 92
  const angle = (Math.PI * 2) / positive.length
  const rings = [0.33, 0.66, 1].map((fraction) =>
    `<circle cx="${cx}" cy="${cy}" r="${outer * fraction}" fill="none" class="answer-chart-grid"></circle>`).join('')
  const sectors = positive.map((point, index) => {
    const start = -Math.PI / 2 + index * angle
    const end = start + angle - 0.02
    const radius = outer * Math.sqrt(point.value / max)
    const color = CHART_COLORS[index % CHART_COLORS.length]
    return `<path d="${chartPieArc(cx, cy, radius, start, end)}" fill="${color}" fill-opacity="0.82">` +
      `<title>${esc(point.label)} ${chartNumberText(point.value)}${unit ? ` ${esc(unit)}` : ''}（${(point.value / total * 100).toFixed(1)}%）</title></path>`
  }).join('')
  const legend = positive.map((point, index) =>
    `<li><span class="answer-chart-dot" style="background:${CHART_COLORS[index % CHART_COLORS.length]}"></span>` +
    `<span class="answer-chart-label">${esc(chartShort(point.label, 12))}</span><strong>${chartNumberText(point.value)}</strong></li>`).join('')
  return `<div class="answer-chart-pie"><svg viewBox="0 0 260 252" role="img" aria-label="极坐标面积图">${rings}${sectors}</svg><ul class="answer-chart-legend">${legend}</ul></div>`
}

/** 玫瑰图：等角度，半径按数值线性放大；与极坐标面积图区分开。 */
function renderRoseChart(points, unit) {
  const positive = points.filter((point) => point.value > 0)
  if (!positive.length) return ''
  const total = positive.reduce((sum, point) => sum + point.value, 0)
  const max = Math.max(...positive.map((point) => point.value))
  const cx = 130
  const cy = 126
  const outer = 96
  const angle = (Math.PI * 2) / positive.length
  const rings = [0.33, 0.66, 1].map((fraction) =>
    `<circle cx="${cx}" cy="${cy}" r="${outer * fraction}" fill="none" class="answer-chart-grid"></circle>`).join('')
  const petals = positive.map((point, index) => {
    const start = -Math.PI / 2 + index * angle
    const end = start + angle - 0.08
    const radius = Math.max(8, outer * point.value / max)
    const color = CHART_COLORS[index % CHART_COLORS.length]
    return `<path d="${chartPieArc(cx, cy, radius, start, end)}" fill="${color}" fill-opacity="0.8">` +
      `<title>${esc(point.label)} ${chartNumberText(point.value)}${unit ? ` ${esc(unit)}` : ''}（${(point.value / total * 100).toFixed(1)}%）</title></path>`
  }).join('')
  const legend = positive.map((point, index) =>
    `<li><span class="answer-chart-dot" style="background:${CHART_COLORS[index % CHART_COLORS.length]}"></span>` +
    `<span class="answer-chart-label">${esc(chartShort(point.label, 12))}</span><strong>${chartNumberText(point.value)}</strong></li>`).join('')
  return `<div class="answer-chart-pie"><svg viewBox="0 0 260 252" role="img" aria-label="玫瑰图">${rings}${petals}</svg><ul class="answer-chart-legend">${legend}</ul></div>`
}

function chartBubblePoint(item, fallbackX) {
  let x = fallbackX
  let y = null
  let r = null
  let label = ''
  let indexed = true
  if (typeof item === 'number') {
    y = item
  } else if (Array.isArray(item)) {
    x = Number(item[0])
    y = Number(item[1])
    r = Number(item[2])
    label = String(item[3] ?? '').trim()
    indexed = false
  } else if (item && typeof item === 'object') {
    x = Number(item.x ?? fallbackX)
    y = Number(item.y ?? item.value)
    r = Number(item.r ?? item.size)
    label = String(item.label ?? item.name ?? '').trim()
    indexed = item.x === undefined
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  return { x, y, r: Number.isFinite(r) && r > 0 ? r : null, label, indexed }
}

function chartBubbleModelOf(spec) {
  const rawSeries = Array.isArray(spec.series) && spec.series.length
    ? spec.series
    : [{ name: '气泡', data: Array.isArray(spec.data) ? spec.data : [] }]
  const series = []
  rawSeries.slice(0, 4).forEach((entry, seriesIndex) => {
    const raw = Array.isArray(entry?.data) ? entry.data : Array.isArray(entry?.values) ? entry.values : []
    const points = raw.map((item, index) => chartBubblePoint(item, index + 1)).filter(Boolean)
    if (!points.length) return
    series.push({
      name: String(entry?.name ?? entry?.label ?? `系列${seriesIndex + 1}`).trim().slice(0, 24) || `系列${seriesIndex + 1}`,
      points,
    })
  })
  if (!series.length) return null
  const indexed = series.every((item) => item.points.every((point) => point.indexed))
  const unit = String(spec.unit ?? '').trim().slice(0, 10)
  return {
    type: 'bubble',
    series,
    indexed,
    xLabel: String(spec.xLabel ?? spec.xAxis ?? (indexed ? '条序' : 'X')).trim().slice(0, 20) || 'X',
    yLabel: String(spec.yLabel ?? spec.yAxis ?? (unit ? `数值（${unit}）` : 'Y')).trim().slice(0, 20) || 'Y',
    title: String(spec.title ?? '数据分析').trim().slice(0, 60) || '数据分析',
  }
}

function renderBubbleChart(model) {
  const width = 640
  const height = 270
  const padding = { left: 58, right: 26, top: 22, bottom: 44 }
  const plotWidth = width - padding.left - padding.right
  const plotHeight = height - padding.top - padding.bottom
  const all = model.series.flatMap((item) => item.points)
  const xDomain = chartNumericDomain(all.map((point) => point.x), model.indexed ? 0 : 0.1)
  const yDomain = chartNumericDomain(all.map((point) => point.y))
  if (!xDomain || !yDomain) return ''
  const sizes = all.map((point) => point.r).filter((value) => value !== null)
  const minSize = sizes.length ? Math.min(...sizes) : 0
  const maxSize = sizes.length ? Math.max(...sizes) : 0
  const xAt = (value) => padding.left + ((value - xDomain.min) / (xDomain.max - xDomain.min)) * plotWidth
  const yAt = (value) => padding.top + ((yDomain.max - value) / (yDomain.max - yDomain.min)) * plotHeight
  const radiusOf = (value) => {
    if (value === null || maxSize === minSize) return 7
    return 4 + Math.sqrt((value - minSize) / (maxSize - minSize)) * 10
  }
  const grid = [0, 1, 2, 3, 4].map((tick) => {
    const x = padding.left + (tick / 4) * plotWidth
    const y = padding.top + (tick / 4) * plotHeight
    return `<line x1="${x}" y1="${padding.top}" x2="${x}" y2="${height - padding.bottom}" class="answer-chart-grid"></line>` +
      `<text class="answer-chart-axis-value" x="${x}" y="${height - padding.bottom + 18}" text-anchor="middle">${chartNumberText(xDomain.min + (tick / 4) * (xDomain.max - xDomain.min))}</text>` +
      `<line x1="${padding.left}" y1="${y}" x2="${width - padding.right}" y2="${y}" class="answer-chart-grid"></line>` +
      `<text class="answer-chart-axis-value" x="${padding.left - 8}" y="${y + 4}" text-anchor="end">${chartNumberText(yDomain.max - (tick / 4) * (yDomain.max - yDomain.min))}</text>`
  }).join('')
  const bubbles = model.series.map((item, seriesIndex) => {
    const color = CHART_COLORS[seriesIndex % CHART_COLORS.length]
    return item.points.map((point) => {
      const tip = [point.label, `${model.xLabel} ${chartNumberText(point.x)}`, `${model.yLabel} ${chartNumberText(point.y)}`]
        .filter(Boolean).join(' · ')
      return `<circle cx="${xAt(point.x)}" cy="${yAt(point.y)}" r="${radiusOf(point.r)}" fill="${color}" fill-opacity="0.3" stroke="${color}" stroke-width="1.8">` +
        `<title>${esc(tip)}</title></circle>`
    }).join('')
  }).join('')
  const axisTitles =
    `<text class="answer-chart-axis-label" x="${padding.left + plotWidth / 2}" y="${height - 8}" text-anchor="middle">${esc(chartShort(model.xLabel, 18))}</text>` +
    `<text class="answer-chart-axis-label" x="14" y="${padding.top + plotHeight / 2}" text-anchor="middle" transform="rotate(-90 14 ${padding.top + plotHeight / 2})">${esc(chartShort(model.yLabel, 18))}</text>`
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="气泡图" preserveAspectRatio="xMinYMid meet">${grid}${axisTitles}${bubbles}</svg>`
}

function chartGaugeModelOf(spec) {
  const value = Number(spec.value)
  if (!Number.isFinite(value)) return null
  const min = Number.isFinite(Number(spec.min)) ? Number(spec.min) : 0
  const max = Number.isFinite(Number(spec.max)) ? Number(spec.max) : Math.max(min + 1, value)
  if (!(max > min)) return null
  return {
    type: 'gauge',
    value: Math.max(min, Math.min(max, value)),
    rawValue: value,
    min,
    max,
    unit: String(spec.unit ?? '').trim().slice(0, 10),
    title: String(spec.title ?? '数据分析').trim().slice(0, 60) || '数据分析',
  }
}

function renderGaugeChart(model) {
  const width = 640
  const height = 300
  const cx = 320
  const cy = 190
  const radius = 118
  const start = Math.PI * 0.75
  const totalAngle = Math.PI * 1.5
  const end = start + totalAngle
  const ratio = (model.value - model.min) / (model.max - model.min)
  const point = (angle, r) => [cx + Math.cos(angle) * r, cy + Math.sin(angle) * r]
  const arc = (from, to) => {
    const [x1, y1] = point(from, radius)
    const [x2, y2] = point(to, radius)
    return `M ${x1} ${y1} A ${radius} ${radius} 0 ${to - from > Math.PI ? 1 : 0} 1 ${x2} ${y2}`
  }
  const progressEnd = start + totalAngle * ratio
  const [nx, ny] = point(progressEnd, radius * 0.78)
  const [mx, my] = point(start, radius + 28)
  const [ex, ey] = point(end, radius + 28)
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="仪表盘" preserveAspectRatio="xMinYMid meet">` +
    `<path d="${arc(start, end)}" fill="none" stroke="#dbe3f0" stroke-width="20" stroke-linecap="round"></path>` +
    `<path d="${arc(start, progressEnd)}" fill="none" stroke="${CHART_COLORS[0]}" stroke-width="20" stroke-linecap="round"></path>` +
    `<line x1="${cx}" y1="${cy}" x2="${nx}" y2="${ny}" stroke="#1f2937" stroke-width="3"></line>` +
    `<circle cx="${cx}" cy="${cy}" r="7" fill="#1f2937"></circle>` +
    `<text class="answer-chart-axis-value" x="${mx}" y="${my}" text-anchor="middle">${chartNumberText(model.min)}</text>` +
    `<text class="answer-chart-axis-value" x="${ex}" y="${ey}" text-anchor="middle">${chartNumberText(model.max)}</text>` +
    `<text class="answer-chart-donut-total" x="${cx}" y="${cy - 16}" text-anchor="middle">${chartNumberText(model.rawValue)}${model.unit ? ` ${esc(model.unit)}` : ''}</text>` +
    `<text class="answer-chart-donut-caption" x="${cx}" y="${cy + 10}" text-anchor="middle">${(ratio * 100).toFixed(1)}%</text></svg>`
}

function renderFunnelChart(points, unit) {
  const positive = points.filter((point) => Number.isFinite(point.value) && point.value >= 0).slice(0, 8)
  if (!positive.length) return ''
  const sorted = [...positive].sort((a, b) => b.value - a.value)
  const max = Math.max(...sorted.map((point) => point.value), 1)
  const width = 640
  const topY = 12
  const stageHeight = 40
  const height = topY + sorted.length * stageHeight + 12
  const maxWidth = 500
  const minWidth = 150
  const stages = sorted.map((point, index) => {
    const y = topY + index * stageHeight
    const topWidth = maxWidth - (maxWidth - minWidth) * (index / Math.max(1, sorted.length))
    const bottomWidth = maxWidth - (maxWidth - minWidth) * ((index + 1) / Math.max(1, sorted.length))
    const color = CHART_COLORS[index % CHART_COLORS.length]
    return `<path d="M ${320 - topWidth / 2} ${y} L ${320 + topWidth / 2} ${y} L ${320 + bottomWidth / 2} ${y + stageHeight - 4} L ${320 - bottomWidth / 2} ${y + stageHeight - 4} Z" fill="${color}" fill-opacity="0.82">` +
      `<title>${esc(point.label)} ${chartNumberText(point.value)}${unit ? ` ${esc(unit)}` : ''}（${(point.value / max * 100).toFixed(0)}%）</title></path>` +
      `<text x="320" y="${y + stageHeight / 2 + 4}" text-anchor="middle" fill="#fff" font-size="12" font-weight="600">${esc(chartShort(point.label, 12))} · ${chartNumberText(point.value)}</text>`
  }).join('')
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="漏斗图" preserveAspectRatio="xMinYMid meet">${stages}</svg>`
}

function chartHeatmapModelOf(spec) {
  const xRaw = Array.isArray(spec.xAxis) ? spec.xAxis : Array.isArray(spec.categoriesX) ? spec.categoriesX : Array.isArray(spec.categories) ? spec.categories : []
  const yRaw = Array.isArray(spec.yAxis) ? spec.yAxis : Array.isArray(spec.categoriesY) ? spec.categoriesY : []
  const rows = Array.isArray(spec.data) ? spec.data : []
  const cells = []
  rows.forEach((row, rowIndex) => {
    if (Array.isArray(row)) {
      if (row.length >= 3 && Number.isFinite(Number(row[2]))) {
        cells.push({ x: Number(row[0]), y: Number(row[1]), value: Number(row[2]) })
      } else {
        row.forEach((value, xIndex) => {
          if (Number.isFinite(Number(value))) cells.push({ x: xIndex, y: rowIndex, value: Number(value) })
        })
      }
    } else if (row && typeof row === 'object') {
      const x = Number(row.x ?? row.xi ?? row.col)
      const y = Number(row.y ?? row.yi ?? row.row)
      const value = Number(row.value ?? row.v)
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(value)) cells.push({ x, y, value })
    }
  })
  if (!cells.length) return null
  const xCount = Math.max(xRaw.length, ...cells.map((cell) => cell.x + 1))
  const yCount = Math.max(yRaw.length, ...cells.map((cell) => cell.y + 1))
  const xLabels = Array.from({ length: Math.min(xCount, 8) }, (_, index) => String(xRaw[index] ?? `第 ${index + 1} 列`))
  const yLabels = Array.from({ length: Math.min(yCount, 8) }, (_, index) => String(yRaw[index] ?? `第 ${index + 1} 行`))
  const kept = cells.filter((cell) => cell.x < 8 && cell.y < 8)
  const values = kept.map((cell) => cell.value)
  return {
    type: 'heatmap',
    xLabels,
    yLabels,
    cells: kept,
    min: Math.min(...values),
    max: Math.max(...values),
    unit: String(spec.unit ?? '').trim().slice(0, 10),
    title: String(spec.title ?? '数据分析').trim().slice(0, 60) || '数据分析',
  }
}

function renderHeatmapChart(model) {
  const width = 640
  const left = 104
  const top = 44
  const cellWidth = Math.min(64, (width - left - 34) / Math.max(1, model.xLabels.length))
  const cellHeight = 42
  const height = top + model.yLabels.length * cellHeight + 24
  const span = model.max - model.min || 1
  const colorAt = (value) => {
    const ratio = (value - model.min) / span
    return `hsl(224 70% ${93 - ratio * 58}%)`
  }
  const xLabels = model.xLabels.map((label, index) =>
    `<text class="answer-chart-axis-label" x="${left + index * cellWidth + cellWidth / 2}" y="${top - 12}" text-anchor="middle">${esc(chartShort(label, 8))}</text>`).join('')
  const yLabels = model.yLabels.map((label, index) =>
    `<text class="answer-chart-axis-label" x="${left - 10}" y="${top + index * cellHeight + cellHeight / 2 + 4}" text-anchor="end">${esc(chartShort(label, 9))}</text>`).join('')
  const cells = model.cells.map((cell) => {
    const x = left + cell.x * cellWidth
    const y = top + cell.y * cellHeight
    const ratio = (cell.value - model.min) / span
    return `<rect x="${x + 2}" y="${y + 2}" width="${cellWidth - 4}" height="${cellHeight - 4}" rx="4" fill="${colorAt(cell.value)}">` +
      `<title>${esc(model.xLabels[cell.x])} · ${esc(model.yLabels[cell.y])} ${chartNumberText(cell.value)}${model.unit ? ` ${esc(model.unit)}` : ''}</title></rect>` +
      (cellWidth >= 42 && cellHeight >= 24
        ? `<text x="${x + cellWidth / 2}" y="${y + cellHeight / 2 + 4}" text-anchor="middle" font-size="11" fill="${ratio > 0.55 ? '#fff' : '#26334d'}">${chartNumberText(cell.value)}</text>`
        : '')
  }).join('')
  const legendColors = [0, 0.25, 0.5, 0.75, 1].map((ratio) =>
    `<rect x="${width - 154 + ratio * 40}" y="${height - 16}" width="24" height="8" fill="hsl(224 70% ${93 - ratio * 58}%)"></rect>`).join('')
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="热力图" preserveAspectRatio="xMinYMid meet">${xLabels}${yLabels}${cells}` +
    `<text class="answer-chart-axis-value" x="${width - 166}" y="${height - 9}" text-anchor="end">低</text><text class="answer-chart-axis-value" x="${width - 46}" y="${height - 9}">高</text>${legendColors}</svg>`
}

function chartWaterfallModelOf(spec) {
  const raw = Array.isArray(spec.data) ? spec.data : []
  const items = []
  let cursor = 0
  for (const [index, entry] of raw.slice(0, 12).entries()) {
    const record = entry && typeof entry === 'object' ? entry : {}
    const value = Number(Array.isArray(entry) ? entry[1] : record.value ?? entry)
    if (!Number.isFinite(value)) continue
    const total = record.total === true || record.isTotal === true
    const start = total ? 0 : cursor
    const end = total ? value : cursor + value
    items.push({
      label: String(record.label ?? (Array.isArray(entry) ? entry[0] : '') ?? `第 ${index + 1} 项`).trim() || `第 ${index + 1} 项`,
      value,
      start,
      end,
      total,
    })
    cursor = end
  }
  if (!items.length) return null
  const values = [0, ...items.flatMap((item) => [item.start, item.end])]
  const max = Math.max(...values)
  const min = Math.min(...values)
  return {
    type: 'waterfall',
    items,
    min,
    max,
    unit: String(spec.unit ?? '').trim().slice(0, 10),
    title: String(spec.title ?? '数据分析').trim().slice(0, 60) || '数据分析',
  }
}

function renderWaterfallChart(model) {
  const width = 640
  const height = 300
  const padding = { left: 50, right: 18, top: 20, bottom: 48 }
  const plotWidth = width - padding.left - padding.right
  const plotHeight = height - padding.top - padding.bottom
  const max = Math.max(0, model.max)
  const min = Math.min(0, model.min)
  const span = max - min || 1
  const yAt = (value) => padding.top + ((max - value) / span) * plotHeight
  const count = model.items.length
  const band = plotWidth / Math.max(1, count)
  const barWidth = band * 0.56
  const zeroY = yAt(0)
  const grid = [0, 1, 2, 3].map((tick) => {
    const y = padding.top + (tick / 3) * plotHeight
    return `<line x1="${padding.left}" y1="${y}" x2="${width - padding.right}" y2="${y}" class="answer-chart-grid"></line>` +
      `<text class="answer-chart-axis-value" x="${padding.left - 8}" y="${y + 4}" text-anchor="end">${chartNumberText(max - (tick / 3) * span)}</text>`
  }).join('')
  const connectors = model.items.slice(1).map((item, index) => {
    const prev = model.items[index]
    const x1 = padding.left + band * (index + 0.5) + barWidth / 2
    const x2 = padding.left + band * (index + 1.5) - barWidth / 2
    return `<line x1="${x1}" y1="${yAt(prev.end)}" x2="${x2}" y2="${yAt(item.total ? 0 : item.start)}" stroke="#94a3b8" stroke-width="1.2" stroke-dasharray="4 3"></line>`
  }).join('')
  const bars = model.items.map((item, index) => {
    const x = padding.left + band * (index + 0.5) - barWidth / 2
    const y = Math.min(yAt(item.start), yAt(item.end))
    const h = Math.max(1, Math.abs(yAt(item.end) - yAt(item.start)))
    const color = item.total ? CHART_COLORS[0] : item.value >= 0 ? '#36b37e' : '#e05252'
    return `<rect x="${x}" y="${y}" width="${barWidth}" height="${h}" rx="4" fill="${color}">` +
      `<title>${esc(item.label)} ${chartNumberText(item.value)}${model.unit ? ` ${esc(model.unit)}` : ''}</title></rect>` +
      `<text class="answer-chart-value" x="${x + barWidth / 2}" y="${Math.min(yAt(item.start), yAt(item.end)) - 5}" text-anchor="middle">${chartNumberText(item.value)}</text>` +
      `<text class="answer-chart-axis-label" x="${x + barWidth / 2}" y="${height - 12}" text-anchor="middle">${esc(chartShort(item.label, 7))}</text>`
  }).join('')
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="瀑布图" preserveAspectRatio="xMinYMid meet">${grid}${connectors}${bars}</svg>`
}

/** ```chart JSON → 气泡里的图表卡片；任何异常都降级成提示，不影响整条消息。 */
function renderChartBlock(rawCode, options = {}) {
  const partial = options.partial === true
  const decoded = decodeAnswerEntities(rawCode)
  let spec = null
  try {
    spec = JSON.parse(decoded)
  } catch {
    if (!partial) return '<div class="answer-chart is-error">图表配置解析失败，已跳过。</div>'
    spec = chartPartialSpec(decoded)
    if (!spec) return ''
  }
  if (!spec || typeof spec !== 'object') return partial ? '' : '<div class="answer-chart is-error">图表配置为空，已跳过。</div>'
  const type = chartTypeOf(spec)
  if (!type) return partial ? '' : `<div class="answer-chart is-error">不支持的图表类型：${esc(String(spec.type ?? ''))}</div>`
  let model = null
  if (type === 'scatter') model = chartScatterModelOf(spec)
  else if (type === 'bubble') model = chartBubbleModelOf(spec)
  else if (type === 'gauge') model = chartGaugeModelOf(spec)
  else if (type === 'heatmap') model = chartHeatmapModelOf(spec)
  else if (type === 'waterfall') model = chartWaterfallModelOf(spec)
  else if (type === 'radar') model = chartRadarModelOf(spec)
  else model = chartModelOf(spec, type)
  if (!model) return partial ? '' : '<div class="answer-chart is-error">图表没有可用的数据点。</div>'
  let body = ''
  const kindLabel = {
    pie: '占比', doughnut: '占比', polarArea: '极坐标分布', rose: '玫瑰占比',
    bar: '纵向对比', horizontalBar: '横向对比', stackedBar: '堆叠对比', groupedBar: '分组对比',
    line: '趋势', area: '面积趋势',
    scatter: '相关分布', bubble: '气泡分布', radar: '多维对比',
    gauge: '进度', funnel: '转化', heatmap: '热力分布', waterfall: '累加',
  }[type]
  if (type === 'pie' || type === 'doughnut' || type === 'polarArea' || type === 'rose') {
    let points = chartPointsOf(model)
    if (points.length === 0) return partial ? '' : '<div class="answer-chart is-error">图表没有可用的数据点。</div>'
    const limit = type === 'polarArea' || type === 'rose' ? 8 : 10
    if (points.length > limit) {
      const rest = points.slice(limit - 1)
      points = [...points.slice(0, limit - 1), { label: '其他', value: rest.reduce((sum, point) => sum + point.value, 0) }]
    }
    points.sort((a, b) => b.value - a.value)
    if (type === 'pie') body = renderPieChart(points, model.unit)
    else if (type === 'doughnut') body = renderDonutChart(points, model.unit)
    else if (type === 'polarArea') body = renderPolarAreaChart(points, model.unit)
    else body = renderRoseChart(points, model.unit)
  } else if (type === 'bar' || type === 'horizontalBar' || type === 'stackedBar' || type === 'groupedBar') {
    const limit = 12
    if (model.categories.length > limit) {
      model.categories = [...model.categories.slice(0, limit), '其他']
      model.series.forEach((item) => {
        const rest = item.values.slice(limit)
        const sum = rest.reduce((total, value) => total + (Number(value) || 0), 0)
        item.values = [...item.values.slice(0, limit), sum]
      })
    }
    if (type === 'horizontalBar') body = renderBarChart(model)
    else body = renderColumnChart(model, type === 'stackedBar' ? 'stacked' : 'grouped')
  } else if (type === 'line' || type === 'area') {
    body = renderLineChart(model, { area: type === 'area' })
  } else if (type === 'scatter') {
    body = renderScatterChart(model)
  } else if (type === 'bubble') {
    body = renderBubbleChart(model)
  } else if (type === 'radar') {
    body = renderRadarChart(model)
  } else if (type === 'gauge') {
    body = renderGaugeChart(model)
  } else if (type === 'funnel') {
    body = renderFunnelChart(chartPointsOf(model), model.unit)
  } else if (type === 'heatmap') {
    body = renderHeatmapChart(model)
  } else if (type === 'waterfall') {
    body = renderWaterfallChart(model)
  }
  if (!body) return partial ? '' : '<div class="answer-chart is-error">图表没有可展示的数值。</div>'
  const unitText = type === 'scatter' || type === 'bubble'
    ? `${model.xLabel} × ${model.yLabel}`
    : type === 'radar'
      ? '各维度归一化'
      : type === 'gauge'
        ? `${chartNumberText(model.min)}–${chartNumberText(model.max)}${model.unit ? ` ${model.unit}` : ''}`
        : type === 'heatmap'
          ? `${model.xLabels.length} × ${model.yLabels.length}${model.unit ? ` · ${model.unit}` : ''}`
          : model.unitRight
            ? [model.unit && `左轴 ${model.unit}`, `右轴 ${model.unitRight}`].filter(Boolean).join(' · ')
            : model.unit
  const hasSeriesLegend = !['pie', 'doughnut', 'polarArea', 'rose', 'gauge', 'funnel', 'heatmap', 'waterfall'].includes(type)
  return `<div class="answer-chart"><div class="answer-chart-head"><span class="answer-chart-title">${esc(model.title)}</span>` +
    `<span class="answer-chart-tools"><span class="answer-chart-kind">${kindLabel}${unitText ? ` · ${esc(unitText)}` : ''}</span>` +
    `<button class="answer-chart-export" type="button" data-chart-export data-tip="把当前图表导出为 PNG 图片" aria-label="导出 PNG">导出 PNG</button></span></div>` +
    `<div class="answer-chart-body">${hasSeriesLegend ? chartLegendHtml(model) : ''}${body}</div></div>`
}

/** 通用 JSON 代码块里如果放的是图表配置，也按图表渲染，不能只认 ```chart。 */
function isChartSpecCode(code) {
  const decoded = decodeAnswerEntities(code).trim()
  if (!decoded.startsWith('{')) return false
  let spec = null
  try {
    spec = JSON.parse(decoded)
  } catch {
    return false
  }
  if (!spec || typeof spec !== 'object') return false
  const type = chartTypeOf(spec)
  if (!type) return false
  if (type === 'gauge') return Number.isFinite(Number(spec.value))
  if (type === 'heatmap') {
    return (Array.isArray(spec.data) && spec.data.length > 0)
      || (Array.isArray(spec.series) && spec.series.length > 0)
  }
  return (Array.isArray(spec.data) && spec.data.length > 0)
    || (Array.isArray(spec.series) && spec.series.length > 0)
}
window.EabChart = { renderChartBlock, isChartSpecCode, chartTypeOf, decodeAnswerEntities }
})();
