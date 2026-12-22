"use client"

import * as React from "react"
import { Slider as SliderPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"

function Slider({
  className,
  defaultValue,
  value,
  min = 0,
  max = 100,
  ...props
}: React.ComponentProps<typeof SliderPrimitive.Root>) {
  const _values = React.useMemo(
    () =>
      Array.isArray(value)
        ? value
        : Array.isArray(defaultValue)
          ? defaultValue
          : [min, max],
    [value, defaultValue, min, max]
  )

  return (
    <SliderPrimitive.Root
      data-slot="slider"
      defaultValue={defaultValue}
      value={value}
      min={min}
      max={max}
      className={cn(
        "relative flex h-6 w-full cursor-pointer touch-none items-center select-none data-disabled:pointer-events-none data-disabled:opacity-45 data-vertical:h-full data-vertical:min-h-40 data-vertical:w-6 data-vertical:flex-col",
        className
      )}
      {...props}
    >
      <SliderPrimitive.Track
        data-slot="slider-track"
        className="relative grow cursor-pointer overflow-hidden rounded-full bg-[var(--line-strong)] data-horizontal:h-1.5 data-horizontal:w-full data-vertical:h-full data-vertical:w-1.5"
      >
        <SliderPrimitive.Range
          data-slot="slider-range"
          className="absolute rounded-full bg-[var(--ink-strong)] select-none data-horizontal:h-full data-vertical:w-full"
        />
      </SliderPrimitive.Track>
      {Array.from({ length: _values.length }, (_, index) => (
        <SliderPrimitive.Thumb
          data-slot="slider-thumb"
          key={index}
          className="relative block size-[1.125rem] shrink-0 cursor-grab touch-none rounded-full border-2 border-card bg-[var(--ink-strong)] shadow-[0_1px_2px_rgba(16,24,40,0.22)] transition-[transform,box-shadow,background-color] duration-150 select-none after:absolute after:-inset-1.5 hover:scale-110 hover:bg-[var(--ink)] hover:ring-4 hover:ring-ring/25 focus-visible:scale-110 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden active:scale-[1.15] active:cursor-grabbing active:bg-[var(--ink)] active:ring-4 active:ring-ring/30 disabled:pointer-events-none"
        />
      ))}
    </SliderPrimitive.Root>
  )
}

export { Slider }
