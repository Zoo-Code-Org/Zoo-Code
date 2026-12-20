import { useCallback, useEffect, useRef } from "react"
import { useQueryClient } from "@tanstack/react-query"

import {
	allRouterModelsProvider,
	RouterModelsMessageType,
	type ExtensionMessage,
	type RouterModels,
	providerIdentifiers,
} from "@roo-code/types"

import { useExtensionState } from "@src/context/ExtensionStateContext"

import { fetchRouterModels } from "./useRouterModels"

/**
 * Keeps Zoo provider models in the shared routerModels query fresh when credentials
 * become available (sign-in or profile seeding) without coupling auth to modelCache.
 */
export function useZooGatewayRouterModelsSync() {
	const queryClient = useQueryClient()
	const { zooCodeIsAuthenticated } = useExtensionState()
	const wasAuthenticatedRef = useRef<boolean | undefined>(undefined)

	const syncZooGatewayModels = useCallback(async () => {
		if (!zooCodeIsAuthenticated) {
			return
		}

		await Promise.all(
			[providerIdentifiers.zooGateway, providerIdentifiers.zooPass].map(async (zooProvider) => {
				try {
					const partial = await fetchRouterModels(zooProvider)
					const zooModels = partial[zooProvider]
					if (zooModels && Object.keys(zooModels).length > 0) {
						queryClient.setQueryData<RouterModels>(
							[RouterModelsMessageType.routerModels, zooProvider],
							partial,
						)
						queryClient.setQueryData<RouterModels>(
							[RouterModelsMessageType.routerModels, allRouterModelsProvider],
							(current) => (current ? { ...current, [zooProvider]: zooModels } : partial),
						)
					}
				} catch {
					// Ignore: the bulk router fetch or the other Zoo catalog may still succeed.
				}
			}),
		)
	}, [queryClient, zooCodeIsAuthenticated])

	useEffect(() => {
		const onMessage = (event: MessageEvent) => {
			const message = event.data as ExtensionMessage
			if (message.type === "zooGatewayCredentialsReady") {
				void syncZooGatewayModels()
			}
		}

		window.addEventListener("message", onMessage)
		return () => window.removeEventListener("message", onMessage)
	}, [syncZooGatewayModels])

	useEffect(() => {
		const wasAuthenticated = wasAuthenticatedRef.current
		wasAuthenticatedRef.current = zooCodeIsAuthenticated

		if (zooCodeIsAuthenticated && wasAuthenticated === false) {
			void syncZooGatewayModels()
		}
	}, [zooCodeIsAuthenticated, syncZooGatewayModels])
}
