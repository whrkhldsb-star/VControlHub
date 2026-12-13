"use client";

import { useCallback, useRef, useState } from "react";

import { api } from "@/lib/http/api-client";
import { supportsLinkedStorageCopy } from "@/lib/storage/drivers/capabilities";

import { getErrorMessage } from "./image-bed-types";

type StorageNode = { id: string; name: string; driver?: string; serverName?: string | null };
type TFn = (key: string, vars?: Record<string, string | number>) => string;

/**
 * The storage nodes an image can be uploaded to ("write") or published from ("read"), a page at a time.
 * Uploads and publish-from-storage accept LOCAL/SFTP nodes only.
 */
export function useImageBedNodes({ t, showToast }: { t: TFn; showToast: (msg: string, tone?: "status" | "alert") => void }) {
	const [storageNodes, setStorageNodes] = useState<Array<{ id: string; name: string }>>([]);
	const [publishNodes, setPublishNodes] = useState<Array<{ id: string; name: string }>>([]);
	const [nodeCursors, setNodeCursors] = useState<{ read?: string; write?: string }>({});
	const loadingNodes = useRef({ read: false, write: false });

	const loadNodes = useCallback(async (operation: "read" | "write", required: boolean, cursor?: string) => {
		if (loadingNodes.current[operation]) return;
		loadingNodes.current[operation] = true;
		try {
			const data = await api.get<StorageNode[] | { nodes: StorageNode[]; nextCursor?: string }>(`/api/storage/nodes?operation=${operation}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
			// Uploads and publish-from-storage accept LOCAL/SFTP nodes only; a WebDAV or File Agent node was offered
			// and then refused on every attempt.
			const nextCursor = Array.isArray(data) ? undefined : data.nextCursor;
			const nodes = (Array.isArray(data) ? data : data.nodes)
				.filter((n) => !n.driver || supportsLinkedStorageCopy(n.driver))
				.map((n) => ({
					id: n.id,
					name: n.serverName ? `${n.name} · ${n.serverName}` : n.name,
				}));
			const setNodes = operation === "write" ? setStorageNodes : setPublishNodes;
			setNodes(previous => cursor ? [...previous, ...nodes.filter(node => !previous.some(item => item.id === node.id))] : nodes);
			setNodeCursors(previous => ({ ...previous, [operation]: nextCursor }));
			if (required && !nodes.length && !cursor && !nextCursor) showToast(t("imageBed.toast.noPublishNodes"), "alert");
		} catch (err) {
			showToast(getErrorMessage(err, t("imageBed.toast.fetchNodesFailed")), "alert");
		} finally {
			loadingNodes.current[operation] = false;
		}
	}, [showToast, t]);

	const fetchStorageNodes = useCallback((required = true) => loadNodes("write", required), [loadNodes]);

	return {
		storageNodes,
		publishNodes,
		loadNodes,
		fetchStorageNodes,
		morePublishNodes: nodeCursors.read ? () => loadNodes("read", false, nodeCursors.read) : undefined,
		moreUploadNodes: nodeCursors.write ? () => loadNodes("write", false, nodeCursors.write) : undefined,
	};
}
