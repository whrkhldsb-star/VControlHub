package main

import "context"

func serve(ctx context.Context, run func(context.Context) error) error { return run(ctx) }
