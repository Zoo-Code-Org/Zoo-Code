import { useEffect, useState } from "react"

export const useRooPortal = (id: string) => {
	const [container, setContainer] = useState<HTMLElement | undefined>(() =>
		typeof document !== "undefined" ? (document.getElementById(id) ?? undefined) : undefined,
	)

	useEffect(() => {
		if (container && container.isConnected) {
			return
		}
		const found = document.getElementById(id) ?? undefined
		if (found !== container) {
			setContainer(found)
		}
	}, [container, id])

	return container
}
