# The run method starts the gh CLI with Deno.Command, which swamp flags.
ACCEPTED_WARNINGS = deno-command

include puddle.mk

.PHONY: test
test: ## Run every extension test
	$(DENO) test --allow-read --allow-run --allow-env extensions/models/
