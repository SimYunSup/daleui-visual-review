import type { ReviewStory } from "./review";

// Storybook 아이디는 "CheckboxGroup"처럼 붙어 있는 단어를 소문자 하나로 만들기 때문에 대표적인 이름만 복원합니다.
const compoundWords: Record<string, string> = {
  checkboxgroup: "CheckboxGroup",
  hstack: "HStack",
  passwordinput: "PasswordInput",
  radiogroup: "RadioGroup",
  textinput: "TextInput",
  vstack: "VStack",
};

function titleCase(slug: string) {
  return slug
    .split("-")
    .filter(Boolean)
    .map((word) => compoundWords[word] ?? word[0].toUpperCase() + word.slice(1))
    .join(" ");
}

export interface StoryName {
  /** 컴포넌트 단위 묶음 키 (아이디의 제목 부분) */
  groupKey: string;
  /** 컴포넌트 이름 (예: "Toggle") */
  group: string;
  /** 스토리 이름 (예: "With Label") */
  name: string;
  /** 전체 이름 (예: "Toggle / With Label") */
  full: string;
}

export function storyName(id: string): StoryName {
  const separator = id.indexOf("--");
  const groupKey = separator < 0 ? id : id.slice(0, separator);
  const group = titleCase(groupKey.replace(/^components-/, "")) || id;
  const name = separator < 0 ? group : titleCase(id.slice(separator + 2));
  return {
    groupKey,
    group,
    name,
    full: separator < 0 ? group : `${group} / ${name}`,
  };
}

export interface StoryGroup {
  key: string;
  label: string;
  stories: { story: ReviewStory; name: StoryName }[];
}

/** 컴포넌트별로 스토리를 묶습니다. 묶음과 스토리 순서는 처음 등장한 순서를 따릅니다. */
export function groupStories(stories: ReviewStory[]) {
  const groups = new Map<string, StoryGroup>();
  for (const story of stories) {
    const name = storyName(story.id);
    const group = groups.get(name.groupKey);
    if (group) group.stories.push({ story, name });
    else
      groups.set(name.groupKey, {
        key: name.groupKey,
        label: name.group,
        stories: [{ story, name }],
      });
  }
  return [...groups.values()];
}
