import { useTranslation } from 'react-i18next'
import { Card } from '@/components/ui/card'
import type { TuningCatalog, TuningGlobalParam, TuningJointParam, TuningMotionParam } from '@/lib/arm'
import { localized } from './validation'

function num(v: number): string {
  return String(Number(v.toPrecision(6)))
}

function paramRange(
  t: (key: string, opts?: Record<string, unknown>) => string,
  p: { lo: number; hi: number; hiByJoint?: number[] | null; unit: string },
): string {
  if (p.hiByJoint && p.hiByJoint.length > 0) {
    return t('tuning:table.rangeByJoint', {
      lo: num(p.lo),
      values: p.hiByJoint.map(num).join('/'),
      unit: p.unit,
    })
  }
  return t('tuning:table.range', { lo: num(p.lo), hi: num(p.hi), unit: p.unit })
}

function ParamRefRow({
  param,
  lang,
  range,
}: {
  param: TuningJointParam | TuningGlobalParam
  lang: string
  range: string
}) {
  return (
    <div className="border-t py-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-mono text-xs font-semibold text-foreground">
          {localized(param.label, lang)}
        </span>
        <span className="font-mono text-[11px] text-muted-foreground">{range}</span>
      </div>
      <p className="mt-0.5 text-xs text-foreground">{localized(param.role, lang)}</p>
      <p className="mt-0.5 text-xs text-muted-foreground">{localized(param.hint, lang)}</p>
      <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
        {localized(param.detail, lang)}
      </p>
    </div>
  )
}

function MotionRefRow({ param, lang, range }: { param: TuningMotionParam; lang: string; range: string }) {
  return (
    <div className="border-t py-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-mono text-xs font-semibold text-foreground">
          {localized(param.label, lang)}
        </span>
        <span className="font-mono text-[11px] text-muted-foreground">{range}</span>
      </div>
      <p className="mt-0.5 text-xs text-muted-foreground">{localized(param.hint, lang)}</p>
    </div>
  )
}

export function TuningGuideView({ catalog }: { catalog: TuningCatalog }) {
  const { t, i18n } = useTranslation(['tuning'])
  const lang = i18n.language.startsWith('en') ? 'en' : 'zh'
  const guide = catalog.guide
  const h = guide.headings[lang] ?? guide.headings.zh
  const formula = (guide.formula[lang] ?? guide.formula.zh).trim()
  const symbols = guide.symbolMap[lang] ?? guide.symbolMap.zh
  const readFirst = guide.readFirst[lang] ?? guide.readFirst.zh
  const symptoms = guide.symptomTable[lang] ?? guide.symptomTable.zh
  const explanation = guide.explanation[lang] ?? guide.explanation.zh

  return (
    <div className="flex flex-col gap-4">
      <Card className="flex flex-col gap-3 rounded-[0.875rem] p-5">
        <h2 className="text-sm font-bold text-foreground">{h.formula}</h2>
        <pre className="overflow-x-auto rounded-lg bg-muted/50 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground">
          {formula}
        </pre>
        <p className="text-xs leading-relaxed text-muted-foreground">
          <span className="font-semibold text-foreground">{h.note}</span> {explanation}
        </p>
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-xs">
            <thead className="bg-muted/50 text-muted-foreground">
              <tr>
                <th className="px-2 py-1.5 text-left font-medium">{h.symbols}</th>
                <th className="px-2 py-1.5 text-left font-medium">{h.ui_param}</th>
              </tr>
            </thead>
            <tbody>
              {symbols.map(([sym, desc]) => (
                <tr key={sym} className="border-t">
                  <td className="px-2 py-1.5 font-mono whitespace-nowrap">{sym}</td>
                  <td className="px-2 py-1.5 text-muted-foreground">{desc}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card className="flex flex-col gap-2 rounded-[0.875rem] p-5">
        <h2 className="text-sm font-bold text-foreground">{h.read_first}</h2>
        <ul className="list-disc space-y-1 pl-5 text-xs leading-relaxed text-muted-foreground">
          {readFirst.map((item, i) => (
            <li key={i}>{item}</li>
          ))}
        </ul>
      </Card>

      <Card className="flex flex-col gap-3 rounded-[0.875rem] p-5">
        <h2 className="text-sm font-bold text-foreground">{h.symptoms}</h2>
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-xs">
            <thead className="bg-muted/50 text-muted-foreground">
              <tr>
                <th className="px-2 py-1.5 text-left font-medium">{h.symptom}</th>
                <th className="px-2 py-1.5 text-left font-medium">{h.first_move}</th>
                <th className="px-2 py-1.5 text-left font-medium">{h.remarks}</th>
              </tr>
            </thead>
            <tbody>
              {symptoms.map(([symptom, move, remarks], i) => (
                <tr key={i} className="border-t align-top">
                  <td className="px-2 py-1.5 font-medium text-foreground">{symptom}</td>
                  <td className="px-2 py-1.5 font-mono text-foreground">{move}</td>
                  <td className="px-2 py-1.5 text-muted-foreground">{remarks}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-muted-foreground italic">{h.footer}</p>
      </Card>

      <Card className="flex flex-col gap-3 rounded-[0.875rem] p-5">
        <h2 className="text-sm font-bold text-foreground">{h.ff_bits}</h2>
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-xs">
            <thead className="bg-muted/50 text-muted-foreground">
              <tr>
                <th className="px-2 py-1.5 text-left font-medium">{h.bit}</th>
                <th className="px-2 py-1.5 text-left font-medium">{h.value}</th>
                <th className="px-2 py-1.5 text-left font-medium">{h.meaning}</th>
              </tr>
            </thead>
            <tbody>
              {catalog.ffBits.map((bit) => (
                <tr key={bit.bit} className="border-t">
                  <td className="px-2 py-1.5 font-mono">FF_{bit.name}</td>
                  <td className="px-2 py-1.5 font-mono">0x{(1 << bit.bit).toString(16).toUpperCase().padStart(2, '0')}</td>
                  <td className="px-2 py-1.5 text-muted-foreground">{localized(bit.label, lang)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card className="flex flex-col gap-3 rounded-[0.875rem] p-5">
        <h2 className="text-sm font-bold text-foreground">{t('tuning:guide.parameterReference')}</h2>
        <details className="rounded-lg border">
          <summary className="cursor-pointer px-3 py-2 text-xs font-semibold">
            {t('tuning:diff.sectionJoints')} ({catalog.joints.length})
          </summary>
          <div className="px-3 pb-3">
            {catalog.joints.map((p) => (
              <ParamRefRow key={p.key} param={p} lang={lang} range={paramRange(t, p)} />
            ))}
          </div>
        </details>
        <details className="rounded-lg border">
          <summary className="cursor-pointer px-3 py-2 text-xs font-semibold">
            {t('tuning:diff.sectionGlobals')} ({catalog.globals.length})
          </summary>
          <div className="px-3 pb-3">
            {catalog.globals.map((p) => (
              <ParamRefRow key={p.key} param={p} lang={lang} range={paramRange(t, p)} />
            ))}
          </div>
        </details>
        <details className="rounded-lg border">
          <summary className="cursor-pointer px-3 py-2 text-xs font-semibold">
            {t('tuning:motion.title')} ({catalog.motion.length})
          </summary>
          <div className="px-3 pb-3">
            {catalog.motion.map((p) => (
              <MotionRefRow key={p.key} param={p} lang={lang} range={paramRange(t, p)} />
            ))}
          </div>
        </details>
      </Card>
    </div>
  )
}
