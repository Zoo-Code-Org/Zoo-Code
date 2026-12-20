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
const zooProviders = [providerIdentifiers.zooGateway, providerIdentifiers.zooPass] as const

export function useZooGatewayRouterModelsSync() {
	const queryClient = useQueryClient()
	const { zooCodeIsAuthenticated } = useExtensionState()
	const syncGeneration = useRef(0)
	const wasAuthenticatedRef = useRef<boolean | undefined>(undefined)
	const invalidateSync = useCallback(() => ++syncGeneration.current, [])

	const syncZooGatewayModels = useCallback(async () => {
		if (!zooCodeIsAuthenticated) {
			return
		}

		const generation = invalidateSync()
		await queryClient.cancelQueries({
			queryKey: [RouterModelsMessageType.routerModels],
			predicate: ({ queryKey }) =>
				queryKey[1] === allRouterModelsProvider || zooProviders.some((provider) => queryKey[1] === provider),
		})
		await Promise.all(
			zooProviders.map(async (zooProvider) => {
				try {
					const partial = await fetchRouterModels(zooProvider)
					const zooModels = partial[zooProvider]
					if (generation === syncGeneration.current && zooModels) {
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
	}, [invalidateSync, queryClient, zooCodeIsAuthenticated])

	useEffect(() => {
		const onMessage = (event: MessageEvent) => {
			const message = event.data as ExtensionMessage
			if (message.type === "zooGatewayCredentialsReady") {
				void syncZooGatewayModels()
			}
		}

		window.addEventListener("message", onMessage)
		return () => {
			invalidateSync()
			window.removeEventListener("message", onMessage)
		}
	}, [invalidateSync, syncZooGatewayModels])

	useEffect(() => {
		const wasAuthenticated = wasAuthenticatedRef.current
		wasAuthenticatedRef.current = zooCodeIsAuthenticated

		if (zooCodeIsAuthenticated && wasAuthenticated === false) {
			void syncZooGatewayModels()
		}
	}, [zooCodeIsAuthenticated, syncZooGatewayModels])
}
