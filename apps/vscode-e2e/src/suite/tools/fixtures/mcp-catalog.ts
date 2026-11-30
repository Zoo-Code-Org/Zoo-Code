export const CATALOG_SERVER_NAME = "catalog"

// Two topics. As in the production catalog, short Jira tools mention jira_search_tickets, whose own
// description is long. Without a name weight, they outrank it.
export const catalogTools = [
	{
		name: "jira_search_tickets",
		description:
			"Run a JQL query and return the matching issues with the requested fields. Page with next_page_token until is_last is true, and keep the query, the fields and max_results the same between pages. Restricted projects are left out and named in a note. An unknown project, status or issue type comes back as an error.",
	},
	{ name: "jira_count_tickets", description: "Count Jira tickets on a board instead of paging jira_search_tickets." },
	{
		name: "jira_get_board",
		description: "Get a Jira board with ticket counts. To list tickets, use jira_search_tickets.",
	},
	{ name: "jira_find_users", description: "Find Jira users for jira_search_tickets assignee filters." },
	{ name: "slack_send_message", description: "Send a Slack message to a channel." },
	{ name: "slack_add_reaction", description: "Add an emoji reaction to a Slack message." },
]

export const catalogToolName = (name: string) => `mcp--${CATALOG_SERVER_NAME}--${name}`

export const DYNAMIC_LOAD_MARKERS = {
	gated: "MCP_DYNAMIC_LOAD_GATED",
	ungated: "MCP_DYNAMIC_LOAD_UNGATED",
	resumed: "MCP_DYNAMIC_LOAD_RESUMED",
}

export const DYNAMIC_LOAD_PROMPTS = {
	gated: `${DYNAMIC_LOAD_MARKERS.gated}: count the jira tickets on the board`,
	ungated: `${DYNAMIC_LOAD_MARKERS.ungated}: list my jira tickets`,
	resumed: `${DYNAMIC_LOAD_MARKERS.resumed}: list them again`,
}

export const DYNAMIC_LOAD_CALL_IDS = {
	load: "call_mcp_dynamic_load_load_001",
	loadDone: "call_mcp_dynamic_load_load_002",
	ungatedDone: "call_mcp_dynamic_load_ungated_001",
	resumedDone: "call_mcp_dynamic_load_resumed_001",
}

export const DYNAMIC_LOAD_QUERY = "jira_search_tickets"
