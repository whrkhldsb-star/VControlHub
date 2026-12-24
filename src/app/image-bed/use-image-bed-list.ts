"use client";

import { useState } from "react";

import { api } from "@/lib/http/api-client";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useDebouncedValue } from "@/lib/hooks/use-debounced-value";
import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";

import type { ImageItem } from "./image-bed-types";

export const IMAGE_PAGE_SIZE = 30;

type ImagePage = { images?: ImageItem[]; total?: number; page?: number };

/**
 * A page of the images the account sees. The search and "everyone's images" stand in the address; the search is
 * asked for once the typing pauses, and from the first request on (a link with a search opened unfiltered).
 * Another filter starts at the first page; the page shown is the one the server answered with, which moves back
 * when the last page was emptied.
 */
export function useImageBedList() {
	const { state: filters, setField } = useUrlQueryState({ q: "", all: "false" });
	const search = filters.q;
	const showAll = filters.all === "true";
	const query = useDebouncedValue(search.trim(), 300);
	const filter = JSON.stringify([query, showAll]);
	const [chosen, setChosen] = useState({ page: 1, filter });
	const requested = chosen.filter === filter ? chosen.page : 1;
	const list = useApiResource<ImagePage>({
		key: JSON.stringify([query, showAll, requested]),
		fetcher: (signal) => {
			const params = new URLSearchParams({ page: String(requested), limit: String(IMAGE_PAGE_SIZE) });
			if (query) params.set("q", query);
			if (showAll) params.set("all", "true");
			return api.get<ImagePage>(`/api/images/list?${params}`, { cache: "no-store", signal });
		},
		keepPreviousData: true,
	});
	const page = list.data?.page ?? requested;

	return {
		images: list.data?.images ?? [],
		total: list.data?.total ?? 0,
		page,
		loading: list.loading,
		error: list.error,
		search,
		setSearch: (value: string) => setField("q", value),
		showAll,
		setShowAll: (value: boolean) => setField("all", value ? "true" : "false"),
		/** Shows page `target`, asking again when it is the one on screen. */
		showPage: (target: number = page) => {
			if (target === requested) void list.reload();
			else setChosen({ page: target, filter });
		},
	};
}
