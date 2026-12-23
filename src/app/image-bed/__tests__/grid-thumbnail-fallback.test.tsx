import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ImageGrid } from "../image-bed-grid-and-modals";
import type { ImageItem } from "../image-bed-types";

const image: ImageItem = {
	id: "img_1", filename: "photo.png", mimeType: "image/png", sizeBytes: 2048, album: null, isPublic: true,
	createdAt: "2026-12-22T10:00:00.000Z", publicUrl: "/i/abc.png",
};

describe("image bed grid", () => {
	it("[P3-17] shows the picture icon in place of a thumbnail that cannot be loaded", () => {
		const t = (key: string) => key;
		render(
			<ImageGrid images={[image]} batchMode={false} selectedIds={new Set()} canDelete={false} formatDate={(iso) => iso}
				formatPublishSource={() => ""} toggleSelect={vi.fn()} setPreviewImage={vi.fn()} copyLink={vi.fn()}
				copyMarkdown={vi.fn()} copyHTML={vi.fn()} requestDelete={vi.fn()} t={t} />,
		);
		const picture = screen.getByRole("img", { name: "photo.png" });
		expect(picture.tagName).toBe("IMG");
		const url = new URL((picture as HTMLImageElement).src);
		expect(url.pathname + url.search).toBe("/i/abc.png?thumb=1");

		fireEvent.error(picture);

		const icon = screen.getByRole("img", { name: "photo.png" });
		expect(icon.tagName).toBe("SPAN");
		expect(icon.querySelector("svg")).toBeInTheDocument();
	});
});
