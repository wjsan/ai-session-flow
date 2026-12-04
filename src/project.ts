import { graphql } from "./github.js";
import type { IssueRef } from "./issue-ref.js";
import { pickPullRequest } from "./link.js";

export interface ProjectField {
  id: string;
  name: string;
  dataType: string;
  options?: SelectOption[];
}

export interface SelectOption {
  id: string;
  name: string;
  color?: string;
  description?: string;
}

export interface ProjectInfo {
  id: string;
  title: string;
  fields: Map<string, ProjectField>;
}

const FIELDS_FRAGMENT = `
  id title
  fields(first: 100) {
    nodes {
      ... on ProjectV2FieldCommon { id name dataType }
      ... on ProjectV2SingleSelectField { options { id name color description } }
    }
  }`;

export async function getProject(owner: string, number: number): Promise<ProjectInfo> {
  const data = await graphql(
    `query($owner: String!, $number: Int!) {
      repositoryOwner(login: $owner) {
        ... on User { projectV2(number: $number) { ${FIELDS_FRAGMENT} } }
        ... on Organization { projectV2(number: $number) { ${FIELDS_FRAGMENT} } }
      }
    }`,
    { owner, number },
  );
  const project = data.repositoryOwner?.projectV2;
  if (!project) throw new Error(`Project ${owner}/${number} not found, or the token cannot read it (needs the project scope).`);
  const fields = new Map<string, ProjectField>();
  for (const f of project.fields.nodes) if (f?.name) fields.set(f.name, f);
  return { id: project.id, title: project.title, fields };
}

export type FieldValues = Record<string, string | undefined>;

export interface ProjectItem {
  itemId: string;
  issueId: string;
  /** Field name → current value (option name for single select, text for text). */
  values: FieldValues;
}

/** Project item of the issue, adding the issue to the project if it is not there yet. */
export async function getOrAddItem(project: ProjectInfo, ref: IssueRef, fieldNames: string[]): Promise<ProjectItem> {
  const aliases = fieldNames
    .map(
      (name, i) => `f${i}: fieldValueByName(name: ${JSON.stringify(name)}) {
        ... on ProjectV2ItemFieldSingleSelectValue { name }
        ... on ProjectV2ItemFieldTextValue { text }
      }`,
    )
    .join("\n");
  const query = `query($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      issue(number: $number) {
        id
        projectItems(first: 50, includeArchived: true) { nodes { id project { id } ${aliases} } }
      }
    }
  }`;
  const read = async () => {
    const data = await graphql(query, { owner: ref.owner, repo: ref.repo, number: ref.number });
    const issue = data.repository?.issue;
    if (!issue) throw new Error(`Issue ${ref.owner}/${ref.repo}#${ref.number} not found.`);
    return issue;
  };

  let issue = await read();
  let node = issue.projectItems.nodes.find((n: any) => n.project.id === project.id);
  if (!node) {
    await graphql(
      `mutation($project: ID!, $content: ID!) { addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } } }`,
      { project: project.id, content: issue.id },
    );
    issue = await read();
    node = issue.projectItems.nodes.find((n: any) => n.project.id === project.id);
    if (!node) throw new Error("Issue was added to the project but the item could not be read back.");
  }
  const values: FieldValues = {};
  fieldNames.forEach((name, i) => {
    const v = node[`f${i}`];
    values[name] = v?.name ?? v?.text ?? undefined;
  });
  return { itemId: node.id, issueId: issue.id, values };
}

function requireField(project: ProjectInfo, name: string): ProjectField {
  const field = project.fields.get(name);
  if (!field) throw new Error(`Field "${name}" does not exist in project "${project.title}". Run \`ai-session-flow init\`.`);
  return field;
}

export async function setSingleSelect(project: ProjectInfo, itemId: string, fieldName: string, optionName: string): Promise<void> {
  const field = requireField(project, fieldName);
  const option = field.options?.find((o) => o.name === optionName);
  if (!option) throw new Error(`Field "${fieldName}" has no option "${optionName}".`);
  await graphql(
    `mutation($p: ID!, $i: ID!, $f: ID!, $o: String!) {
      updateProjectV2ItemFieldValue(input: { projectId: $p, itemId: $i, fieldId: $f, value: { singleSelectOptionId: $o } }) { clientMutationId }
    }`,
    { p: project.id, i: itemId, f: field.id, o: option.id },
  );
}

export async function setText(project: ProjectInfo, itemId: string, fieldName: string, text: string): Promise<void> {
  const field = requireField(project, fieldName);
  await graphql(
    `mutation($p: ID!, $i: ID!, $f: ID!, $t: String!) {
      updateProjectV2ItemFieldValue(input: { projectId: $p, itemId: $i, fieldId: $f, value: { text: $t } }) { clientMutationId }
    }`,
    { p: project.id, i: itemId, f: field.id, t: text },
  );
}

export async function clearField(project: ProjectInfo, itemId: string, fieldName: string): Promise<void> {
  const field = requireField(project, fieldName);
  await graphql(
    `mutation($p: ID!, $i: ID!, $f: ID!) {
      clearProjectV2ItemFieldValue(input: { projectId: $p, itemId: $i, fieldId: $f }) { clientMutationId }
    }`,
    { p: project.id, i: itemId, f: field.id },
  );
}

export async function createSingleSelectField(project: ProjectInfo, name: string, options: { name: string; color: string }[]): Promise<void> {
  await graphql(
    `mutation($p: ID!, $n: String!, $o: [ProjectV2SingleSelectFieldOptionInput!]) {
      createProjectV2Field(input: { projectId: $p, dataType: SINGLE_SELECT, name: $n, singleSelectOptions: $o }) { clientMutationId }
    }`,
    { p: project.id, n: name, o: options.map((o) => ({ ...o, description: "" })) },
  );
}

/**
 * Replaces the option list of a single-select field. Options sent with their `id` are kept
 * (with their item values); options without one are created. An option left out is deleted,
 * so callers always send every existing option (see init's mergeOptions).
 */
export async function updateSingleSelectOptions(
  field: ProjectField,
  options: { id?: string; name: string; color: string; description: string }[],
): Promise<SelectOption[]> {
  const data = await graphql(
    `mutation($f: ID!, $o: [ProjectV2SingleSelectFieldOptionInput!]) {
      updateProjectV2Field(input: { fieldId: $f, singleSelectOptions: $o }) {
        projectV2Field { ... on ProjectV2SingleSelectField { options { id name color description } } }
      }
    }`,
    { f: field.id, o: options },
  );
  return data.updateProjectV2Field.projectV2Field.options;
}

export async function createTextField(project: ProjectInfo, name: string): Promise<void> {
  await graphql(
    `mutation($p: ID!, $n: String!) {
      createProjectV2Field(input: { projectId: $p, dataType: TEXT, name: $n }) { clientMutationId }
    }`,
    { p: project.id, n: name },
  );
}

export type FieldWrite =
  | { itemId: string; field: string; option: string }
  | { itemId: string; field: string; text: string }
  | { itemId: string; field: string; clear: true };

/** All field writes in one GraphQL request (aliased mutations). */
export async function writeFields(project: ProjectInfo, writes: FieldWrite[]): Promise<void> {
  if (!writes.length) return;
  const parts = writes.map((w, i) => {
    const field = requireField(project, w.field);
    const base = `projectId: ${JSON.stringify(project.id)}, itemId: ${JSON.stringify(w.itemId)}, fieldId: ${JSON.stringify(field.id)}`;
    if ("clear" in w) return `m${i}: clearProjectV2ItemFieldValue(input: { ${base} }) { clientMutationId }`;
    let value: string;
    if ("option" in w) {
      const option = field.options?.find((o) => o.name === w.option);
      if (!option) throw new Error(`Field "${w.field}" has no option "${w.option}".`);
      value = `{ singleSelectOptionId: ${JSON.stringify(option.id)} }`;
    } else {
      value = `{ text: ${JSON.stringify(w.text)} }`;
    }
    return `m${i}: updateProjectV2ItemFieldValue(input: { ${base}, value: ${value} }) { clientMutationId }`;
  });
  await graphql(`mutation {\n${parts.join("\n")}\n}`);
}

export async function addComment(subjectId: string, body: string): Promise<void> {
  await graphql(
    `mutation($s: ID!, $b: String!) { addComment(input: { subjectId: $s, body: $b }) { clientMutationId } }`,
    { s: subjectId, b: body },
  );
}

/**
 * Board column to move to, or undefined when the card must not move:
 * forward only, by the option order of the field (spec §5.1).
 */
export function forwardColumn(options: { name: string }[], current: string | undefined, target: string): string | undefined {
  const targetIndex = options.findIndex((o) => o.name === target);
  if (targetIndex < 0) throw new Error(`Board column "${target}" does not exist.`);
  if (current === undefined) return target;
  const currentIndex = options.findIndex((o) => o.name === current);
  return targetIndex > currentIndex ? target : undefined;
}

export interface BoardItem {
  itemId: string;
  issueId: string;
  owner: string;
  repo: string;
  number: number;
  values: FieldValues;
}

/** Every issue on the Project with the given field values (pull requests and drafts are skipped). */
export async function listProjectItems(project: ProjectInfo, fieldNames: string[]): Promise<BoardItem[]> {
  const aliases = fieldNames
    .map(
      (name, i) => `f${i}: fieldValueByName(name: ${JSON.stringify(name)}) {
        ... on ProjectV2ItemFieldSingleSelectValue { name }
        ... on ProjectV2ItemFieldTextValue { text }
      }`,
    )
    .join("\n");
  const items: BoardItem[] = [];
  let after: string | null = null;
  for (;;) {
    const data: any = await graphql(
      `query($id: ID!, $after: String) {
        node(id: $id) {
          ... on ProjectV2 {
            items(first: 100, after: $after) {
              pageInfo { hasNextPage endCursor }
              nodes {
                id
                content { ... on Issue { id number repository { name owner { login } } } }
                ${aliases}
              }
            }
          }
        }
      }`,
      { id: project.id, after },
    );
    const page = data.node.items;
    for (const n of page.nodes) {
      if (!n.content?.number) continue;
      const values: FieldValues = {};
      fieldNames.forEach((name, i) => {
        const v = n[`f${i}`];
        values[name] = v?.name ?? v?.text ?? undefined;
      });
      items.push({
        itemId: n.id,
        issueId: n.content.id,
        owner: n.content.repository.owner.login,
        repo: n.content.repository.name,
        number: n.content.number,
        values,
      });
    }
    if (!page.pageInfo.hasNextPage) return items;
    after = page.pageInfo.endCursor;
  }
}

export interface PullRequestInfo {
  repo: string;
  number: number;
  state: "OPEN" | "CLOSED" | "MERGED";
  baseRefName: string;
  headRefName: string;
  mergedAt?: string;
}

const PR_FIELDS = "number state baseRefName headRefName mergedAt repository { nameWithOwner }";

/**
 * Pull requests of an issue: those that reference or are linked to it, plus those
 * of its repository whose branch is named after it (pattern's first group = issue number).
 */
export async function issuePullRequests(ref: IssueRef, branchPattern: string): Promise<PullRequestInfo[]> {
  const data: any = await graphql(
    `query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        issue(number: $number) {
          timelineItems(last: 100, itemTypes: [CROSS_REFERENCED_EVENT, CONNECTED_EVENT]) {
            nodes {
              ... on CrossReferencedEvent { source { ... on PullRequest { ${PR_FIELDS} } } }
              ... on ConnectedEvent { subject { ... on PullRequest { ${PR_FIELDS} } } }
            }
          }
        }
        pullRequests(last: 50, orderBy: { field: UPDATED_AT, direction: ASC }) { nodes { ${PR_FIELDS} } }
      }
    }`,
    { owner: ref.owner, repo: ref.repo, number: ref.number },
  );
  const found = new Map<string, PullRequestInfo>();
  const add = (pr: any) => {
    if (!pr?.number) return;
    const info: PullRequestInfo = {
      repo: pr.repository.nameWithOwner,
      number: pr.number,
      state: pr.state,
      baseRefName: pr.baseRefName,
      headRefName: pr.headRefName,
      mergedAt: pr.mergedAt ?? undefined,
    };
    found.set(`${info.repo}#${info.number}`, info);
  };
  for (const n of data.repository?.issue?.timelineItems.nodes ?? []) add(n.source ?? n.subject);
  const pattern = new RegExp(branchPattern);
  for (const pr of data.repository?.pullRequests.nodes ?? []) {
    const m = pattern.exec(pr.headRefName);
    if (m?.[1] && Number(m[1]) === ref.number) add(pr);
  }
  return [...found.values()];
}

export interface ReleaseInfo {
  tagName: string;
  publishedAt: string;
}

export async function latestReleases(repo: string, count = 30): Promise<ReleaseInfo[]> {
  const [owner, name] = repo.split("/");
  const data: any = await graphql(
    `query($owner: String!, $name: String!, $count: Int!) {
      repository(owner: $owner, name: $name) {
        releases(first: $count, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { tagName publishedAt isDraft } }
      }
    }`,
    { owner, name, count },
  );
  return (data.repository?.releases.nodes ?? [])
    .filter((r: any) => !r.isDraft && r.publishedAt)
    .map((r: any) => ({ tagName: r.tagName, publishedAt: r.publishedAt }));
}

/** Comment of the issue whose body contains the marker, if any. */
export async function findComment(ref: IssueRef, marker: string): Promise<{ id: string; url: string } | undefined> {
  const data: any = await graphql(
    `query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) { issue(number: $number) { comments(last: 100) { nodes { id url body } } } }
    }`,
    { owner: ref.owner, repo: ref.repo, number: ref.number },
  );
  const c = (data.repository?.issue?.comments.nodes ?? []).find((n: any) => n.body.includes(marker));
  return c ? { id: c.id, url: c.url } : undefined;
}

export async function updateComment(id: string, body: string): Promise<string> {
  const data: any = await graphql(
    `mutation($id: ID!, $b: String!) { updateIssueComment(input: { id: $id, body: $b }) { issueComment { url } } }`,
    { id, b: body },
  );
  return data.updateIssueComment.issueComment.url;
}

export async function addCommentUrl(subjectId: string, body: string): Promise<string> {
  const data: any = await graphql(
    `mutation($s: ID!, $b: String!) { addComment(input: { subjectId: $s, body: $b }) { commentEdge { node { url } } } }`,
    { s: subjectId, b: body },
  );
  return data.addComment.commentEdge.node.url;
}

export interface PullRequestBody {
  id: string;
  /** owner/repo of the pull request. */
  repo: string;
  number: number;
  url: string;
  body: string;
}

const PR_BODY_FIELDS = "id number url body repository { nameWithOwner }";

/**
 * A pull request by number, or the most recent open one whose head is that branch of this same
 * repository (the fallback when the output of `gh pr create` had no URL). Pull requests from a
 * fork's branch with the same name are skipped (pickPullRequest).
 */
export async function findPullRequest(owner: string, repo: string, which: number | string): Promise<PullRequestBody | undefined> {
  let pr: any;
  if (typeof which === "number") {
    const data: any = await graphql(
      `query($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) { pullRequest(number: $number) { ${PR_BODY_FIELDS} } }
      }`,
      { owner, repo, number: which },
    );
    pr = data.repository?.pullRequest;
  } else {
    const data: any = await graphql(
      `query($owner: String!, $repo: String!, $head: String!) {
        repository(owner: $owner, name: $repo) {
          pullRequests(headRefName: $head, states: OPEN, first: 10, orderBy: { field: CREATED_AT, direction: DESC }) {
            nodes { ${PR_BODY_FIELDS} headRepository { nameWithOwner } }
          }
        }
      }`,
      { owner, repo, head: which },
    );
    pr = pickPullRequest(data.repository?.pullRequests.nodes ?? [], `${owner}/${repo}`);
  }
  return pr ? { id: pr.id, repo: pr.repository.nameWithOwner, number: pr.number, url: pr.url, body: pr.body ?? "" } : undefined;
}

export async function updatePullRequestBody(id: string, body: string): Promise<void> {
  await graphql(`mutation($id: ID!, $b: String!) { updatePullRequest(input: { pullRequestId: $id, body: $b }) { clientMutationId } }`, { id, b: body });
}
