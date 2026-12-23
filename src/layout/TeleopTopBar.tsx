import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { useTeleopStatus } from '@/features/teleop/useTeleop'
import { teleopClient } from '@/features/teleop/teleopClient'

/** 同构遥操页顶栏：标题、模拟徽标、以及常驻的急停入口（全失能）。 */
export function TeleopTopBar() {
  const { t } = useTranslation(['nav', 'teleop'])
  const status = useTeleopStatus()
  const [busy, setBusy] = useState(false)
  const armActive = status?.arm.active === true

  const estop = () => {
    setBusy(true)
    void teleopClient
      .estop()
      .catch((err: unknown) => {
        toast.error(t('teleop:arm.estopFailed', {
          message: err instanceof Error ? err.message : String(err),
        }), { id: 'teleop-estop-failed' })
      })
      .finally(() => setBusy(false))
  }

  return (
    <div className="flex h-14 flex-none basis-14 items-center justify-between border-b bg-card px-[1.125rem]">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <div className="flex-none text-base font-bold text-foreground">{t('nav:teleopTitle')}</div>
        {status?.fake ? (
          <span className="rounded-full bg-warn-soft px-2 py-0.5 text-[0.6875rem] font-medium text-warn">
            {t('teleop:fakeBadge')}
          </span>
        ) : null}
      </div>
      <Button
        type="button"
        id="teleop-topbar-estop"
        data-testid="teleop-topbar-estop"
        variant="outline"
        size="sm"
        disabled={!armActive || busy}
        onClick={estop}
        title={t('teleop:arm.estopHint')}
        className="h-8 flex-none rounded-lg border-danger-line bg-danger-soft text-danger hover:bg-danger-line"
      >
        {t('teleop:arm.estop')}
      </Button>
    </div>
  )
}
