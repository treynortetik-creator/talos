// The bell and its number, the same in the sidebar and the phone's menu. The number sits on the bell's upper right corner. It
// stops growing at 22 px, and as the text gets larger it moves out beside the bell, which moves left to make room: at the
// largest text both still fit the button's 44 px and the bell can be seen.
import { IconBell } from '../../ui/icons.tsx'

export function BellWithCount({ count, fresh }: { count: number; fresh: boolean }) {
  return (
    <span className={count > 0 ? 'relative block translate-x-[clamp(-11px,(16px-1rem)*1.4,0px)]' : 'relative block'}>
      <IconBell width={18} height={18} />
      {count === 0 && fresh && (
        <span
          data-testid="bell-dot"
          aria-hidden="true"
          className="absolute top-[-1px] right-[-1px] size-[8px] rounded-pill bg-accent shadow-[0_0_0_2px_var(--chrome)]"
        />
      )}
      {count > 0 && (
        <span
          data-testid="bell-count"
          aria-hidden="true"
          className="absolute top-[clamp(-11px,-11px+(1rem-16px)*1.1,-2px)] left-[clamp(9px,9px+(1rem-16px)*1.25,19px)] min-w-[min(1.25rem,22px)] rounded-pill bg-accent px-[min(0.25rem,4px)] text-center font-mono text-[length:min(var(--text-xs),14px)] text-on-accent leading-[min(1.25rem,22px)]"
        >
          {count}
        </span>
      )}
    </span>
  )
}
