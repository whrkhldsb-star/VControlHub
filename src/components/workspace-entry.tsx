"use client";

import dynamic from "next/dynamic";

// Next splits a client import here. The server layout renders this entry only for a signed-in workspace.
export const Workspace = dynamic(() => import("./workspace-shell"));
