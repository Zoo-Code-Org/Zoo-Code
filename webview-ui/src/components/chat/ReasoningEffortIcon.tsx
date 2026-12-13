import React from "react"

import type { ReasoningEffortSetting } from "@roo-code/types"

import brainStatic from "@/assets/reasoning-effort/brain.png"
import elephantAnimated from "@/assets/reasoning-effort/elephant.gif"
import elephantStatic from "@/assets/reasoning-effort/elephant.png"
import hawkAnimated from "@/assets/reasoning-effort/hawk.gif"
import hawkStatic from "@/assets/reasoning-effort/hawk.png"
import lemmingAnimated from "@/assets/reasoning-effort/lemming.gif"
import lemmingStatic from "@/assets/reasoning-effort/lemming.png"
import mandrillAnimated from "@/assets/reasoning-effort/mandrill.gif"
import mandrillStatic from "@/assets/reasoning-effort/mandrill.png"
import meerkatAnimated from "@/assets/reasoning-effort/meerkat.gif"
import meerkatStatic from "@/assets/reasoning-effort/meerkat.png"
import { cn } from "@/lib/utils"

export type ReasoningEffortIconValue = "default" | ReasoningEffortSetting

interface ReasoningEffortArtwork {
	animal: string
	staticSrc: string
	animatedSrc?: string
}

export const reasoningEffortArtwork = {
	default: { animal: "Brain", staticSrc: brainStatic },
	low: { animal: "Lemming", staticSrc: lemmingStatic, animatedSrc: lemmingAnimated },
	medium: { animal: "Meerkat", staticSrc: meerkatStatic, animatedSrc: meerkatAnimated },
	high: { animal: "Hawk", staticSrc: hawkStatic, animatedSrc: hawkAnimated },
	xhigh: { animal: "Elephant", staticSrc: elephantStatic, animatedSrc: elephantAnimated },
	max: { animal: "Mandrill", staticSrc: mandrillStatic, animatedSrc: mandrillAnimated },
} as const satisfies Partial<Record<ReasoningEffortIconValue, ReasoningEffortArtwork>>

const animationReady = new Set<string>()
const animationListeners = new Map<string, Set<() => void>>()
const animationPreloads = new Map<string, HTMLImageElement>()

function getArtwork(value: ReasoningEffortIconValue): ReasoningEffortArtwork {
	return reasoningEffortArtwork[value as keyof typeof reasoningEffortArtwork] ?? reasoningEffortArtwork.default
}

function preloadAnimation(src: string) {
	if (animationReady.has(src) || animationPreloads.has(src)) return

	const image = new Image()
	animationPreloads.set(src, image)
	image.onload = () => {
		animationReady.add(src)
		animationPreloads.delete(src)
		animationListeners.get(src)?.forEach((listener) => listener())
	}
	image.onerror = () => animationPreloads.delete(src)
	image.src = src
}

export function usePrefersReducedMotion() {
	const [prefersReducedMotion, setPrefersReducedMotion] = React.useState(
		() => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false,
	)

	React.useEffect(() => {
		const mediaQuery = window.matchMedia?.("(prefers-reduced-motion: reduce)")
		if (!mediaQuery) return

		const handleChange = (event: MediaQueryListEvent) => setPrefersReducedMotion(event.matches)
		setPrefersReducedMotion(mediaQuery.matches)
		mediaQuery.addEventListener("change", handleChange)
		return () => mediaQuery.removeEventListener("change", handleChange)
	}, [])

	return prefersReducedMotion
}

export function usePreloadReasoningEffortAnimations(values: ReadonlyArray<ReasoningEffortIconValue>) {
	const prefersReducedMotion = usePrefersReducedMotion()

	React.useEffect(() => {
		if (prefersReducedMotion) return

		values.forEach((value) => {
			const animatedSrc = getArtwork(value).animatedSrc
			if (animatedSrc) preloadAnimation(animatedSrc)
		})
	}, [prefersReducedMotion, values])
}

export function getReasoningEffortDisplayLabel(value: ReasoningEffortIconValue, translatedEffort: string) {
	const artwork = reasoningEffortArtwork[value as keyof typeof reasoningEffortArtwork]
	if (!artwork || value === "default") return translatedEffort

	return `${artwork.animal} (${translatedEffort})`
}

interface ReasoningEffortIconProps {
	value: ReasoningEffortIconValue
	label: string
	size: 20 | 24
	hoverTargetRef: React.RefObject<HTMLElement | null>
	className?: string
}

export function ReasoningEffortIcon({ value, label, size, hoverTargetRef, className }: ReasoningEffortIconProps) {
	const prefersReducedMotion = usePrefersReducedMotion()
	const artwork = getArtwork(value)
	const [hovered, setHovered] = React.useState(false)
	const [readyAnimatedSrc, setReadyAnimatedSrc] = React.useState<string | undefined>(() =>
		artwork.animatedSrc && animationReady.has(artwork.animatedSrc) ? artwork.animatedSrc : undefined,
	)

	React.useEffect(() => {
		const target = hoverTargetRef.current
		if (!target) return

		const handleEnter = () => setHovered(true)
		const handleLeave = () => setHovered(false)
		target.addEventListener("mouseenter", handleEnter)
		target.addEventListener("mouseleave", handleLeave)

		return () => {
			target.removeEventListener("mouseenter", handleEnter)
			target.removeEventListener("mouseleave", handleLeave)
		}
	}, [hoverTargetRef])

	React.useEffect(() => {
		const animatedSrc = artwork.animatedSrc
		setReadyAnimatedSrc(animatedSrc && animationReady.has(animatedSrc) ? animatedSrc : undefined)
		if (!animatedSrc || prefersReducedMotion) return

		const handleReady = () => setReadyAnimatedSrc(animatedSrc)
		const listeners = animationListeners.get(animatedSrc) ?? new Set<() => void>()
		listeners.add(handleReady)
		animationListeners.set(animatedSrc, listeners)
		preloadAnimation(animatedSrc)

		return () => {
			listeners.delete(handleReady)
			if (listeners.size === 0) animationListeners.delete(animatedSrc)
		}
	}, [artwork.animatedSrc, prefersReducedMotion])

	const shouldAnimate =
		hovered && readyAnimatedSrc === artwork.animatedSrc && !prefersReducedMotion && artwork.animatedSrc

	return (
		<img
			src={shouldAnimate ? artwork.animatedSrc : artwork.staticSrc}
			alt=""
			aria-hidden="true"
			data-testid={`reasoning-effort-icon-${value}`}
			data-animated={shouldAnimate ? "true" : "false"}
			data-label={label}
			className={cn(size === 20 ? "size-5" : "size-6", "shrink-0 object-contain", className)}
		/>
	)
}
