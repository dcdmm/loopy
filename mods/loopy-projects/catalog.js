// The shared value is an icon name or one emoji, never a path. Keep the
// project identity independent of the current directory and display name.
export function iconKey(space, environment) {
  return JSON.stringify(["loopy.projects.icon", space.machine || environment, space.id]);
}

const NAME = /^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9_-]+)*$/i;
// Also accept pasted flags, keycaps, variation selectors, skin tones, and
// joined pictographs such as 👩🏽‍💻. Do not accept text around an emoji.
const ONE_EMOJI = /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|\p{Extended_Pictographic}\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)$/u;
const isEmoji = value => value.length <= 64 && ONE_EMOJI.test(value);
const agents = ["codex", "antigravity"];

export function validIcon(value) {
  return typeof value === "string" && (isEmoji(value) || agents.includes(value) || NAME.test(value));
}

export function iconPath(value) {
  if (!validIcon(value) || isEmoji(value)) return null;
  return agents.includes(value) ? `icons/${value}.svg` : `mods/better-icons/icons/${value}.svg`;
}

// Only the picker is curated. iconPath still resolves previously saved
// names from the full pack. One group is one row, in display order.
function row(name, tags, entries) {
  return {
    name, tags: (name + " " + tags).toLowerCase(),
    items: entries.map(([value, label, aliases = ""]) => ({
      value, label, words: (value + " " + label + " " + aliases).toLowerCase(),
    })),
  };
}

export const icons = [
  row("AI tools", "智能体 人工智能 AI工具 助手 agents", [
    ["codex", "Codex", "openai"], ["claude", "Claude Code", "anthropic"],
    ["antigravity", "Antigravity", "agy google"], ["gemini-ai", "Gemini", "google"],
    ["copilot", "GitHub Copilot"], ["cursor", "Cursor"], ["opencode", "OpenCode"], ["agent", "Agent", "机器人"],
  ]),
  row("Languages", "编程语言 后端 backend", [
    ["python", "Python", "py"], ["go", "Go", "golang"], ["rust", "Rust", "rs"], ["java", "Java"],
    ["cpp", "C++"], ["csharp", "C#"], ["php", "PHP"], ["kotlin", "Kotlin", "android"],
  ]),
  row("Web", "前端 frontend 网页", [
    ["javascript", "JavaScript", "js"], ["typescript", "TypeScript", "ts"], ["nodejs", "Node.js"],
    ["react", "React"], ["next", "Next.js"], ["vue", "Vue.js"], ["angular", "Angular"], ["svelte", "Svelte"],
  ]),
  row("Dev tools", "开发工具", [
    ["vscode", "VS Code", "编辑器"], ["console", "Terminal", "shell 终端"], ["git", "Git"],
    ["folder-github", "GitHub", "gh"], ["gitlab", "GitLab"], ["npm", "npm"], ["markdown", "Markdown", "md 文档"],
    ["figma", "Figma", "design 设计"],
  ]),
  row("Services", "服务 云 cloud 运维 devops 部署", [
    ["docker", "Docker", "容器"], ["kubernetes", "Kubernetes", "k8s"], ["nginx", "NGINX"],
    ["database", "Database", "sql db 数据库"], ["supabase", "Supabase"], ["firebase", "Firebase"],
    ["azure", "Azure"], ["gcp", "Google Cloud"],
  ]),
  row("Folders", "文件夹 目录", [
    ["folder", "Folder"], ["folder-project", "Project", "项目"], ["folder-src", "Source", "代码"],
    ["folder-api", "API", "接口"], ["folder-server", "Server", "服务器"], ["folder-test", "Tests", "测试"],
    ["folder-docs", "Docs", "文档"], ["folder-tools", "Tools", "工具"],
  ]),
];

function symbols(name, tags, choices) {
  return row(name, tags, choices.split(" ").map(pair => {
    const [value, words] = pair.split(":");
    const [label, ...aliases] = words.split(",");
    return [value, label, aliases.join(" ")];
  }));
}

export const labels = [
  symbols("Tags", "标签 标记 label bookmark", "🏷️:标签,tag 🔖:书签,bookmark 📌:置顶,pin,固定 📍:定位,location 🗂️:分类,index 📑:索引,tabs 🎗️:丝带,ribbon 🚩:旗帜,flag"),
  symbols("Priority", "标签 priority 优先级 重要 重点", "⭐:收藏,star,favorite 🌟:推荐,highlight 🔥:热门,hot ⚡:快速,fast ❗:重要,important ‼️:紧急,urgent ⚠️:警告,warning 🆘:求助,sos"),
  symbols("Status", "标签 状态 进度 任务 progress", "🆕:新建,new 📋:待办,todo 🚧:进行中,wip,doing ⏳:等待,waiting ⏸️:暂停,pause ⛔:阻塞,blocked ✅:完成,done ❌:取消,cancel,失败"),
  symbols("Numbers", "标签 编号 数字 排序 number", "1️⃣:一,1 2️⃣:二,2 3️⃣:三,3 4️⃣:四,4 5️⃣:五,5 6️⃣:六,6 7️⃣:七,7 8️⃣:八,8"),
  symbols("Dots", "标签 颜色 圆形 圆点 color circle", "🔴:红,red 🟠:橙,orange 🟡:黄,yellow 🟢:绿,green 🔵:蓝,blue 🟣:紫,purple ⚫:黑,black ⚪:白,white"),
  symbols("Squares", "标签 颜色 方块 方形 color square", "🟥:红,red 🟧:橙,orange 🟨:黄,yellow 🟩:绿,green 🟦:蓝,blue 🟪:紫,purple ⬛:黑,black ⬜:白,white"),
];

export const general = [
  symbols("Projects", "项目 工作 work", "🚀:启动,rocket,火箭 🎯:目标,target 💡:想法,idea 🧩:模块,puzzle 📂:文件夹,folder 📦:包,package 📝:笔记,note 📚:文档,docs,books"),
  symbols("Dev tools", "开发工具 tech code", "🤖:机器人,ai,人工智能,robot 🧠:大脑,ai,人工智能,brain 🧑‍💻:程序员,coder 💻:电脑,laptop 🛠️:工具,tools ⚙️:设置,gear 🐛:缺陷,bug,虫 🧪:测试,test"),
  symbols("Faces", "表情 笑脸", "😀:开心,smile 😂:笑哭,joy,笑 🥰:喜欢,love 😎:酷,cool 🤔:思考,think 🥳:庆祝,party 👻:幽灵,ghost 👽:外星人,alien"),
  symbols("Animals", "动物", "🐱:猫,cat 🐶:狗,dog 🐰:兔,rabbit 🦫:河狸,beaver,loopy 🐼:熊猫,panda 🦊:狐狸,fox 🐧:企鹅,penguin 🐳:鲸鱼,whale"),
  symbols("Nature", "自然", "🌱:幼苗,seed 🌳:树,tree 🌸:樱花,blossom 🍀:幸运,clover ☀️:太阳,sun 🌙:月亮,moon 🪐:星球,planet 🌈:彩虹,rainbow"),
  symbols("Hearts", "爱心 心形 颜色 color", "❤️:红,red 🧡:橙,orange 💛:黄,yellow 💚:绿,green 💙:蓝,blue 💜:紫,purple 🖤:黑,black 🤍:白,white"),
];

// Search across both emoji sections without interleaving unrelated rows.
// A pasted emoji can always be used, even if it isn't a suggestion.
export function matches(rows, query) {
  const text = query.trim().toLowerCase();
  if (!text) return rows;
  if (isEmoji(text)) return [row("Emoji", "", [[text, text]])];
  const words = text.split(/\s+/);
  // Match short codes as words: Go isn't Google, AI isn't "waiting".
  const has = (terms, w) => /^[a-z]{2}$/.test(w) ? terms.split(/[ .-]+/).includes(w) : terms.includes(w);
  const exact = item => item.value === text || item.label.toLowerCase() === text;
  return rows.map(group => {
    const terms = words.filter(w => !has(group.tags, w));
    const items = group.items.filter(item => terms.every(w => has(item.words, w)));
    return { ...group, items: items.sort((a, b) => Number(exact(b)) - Number(exact(a))) };
  }).filter(group => group.items.length)
    .sort((a, b) => Number(exact(b.items[0])) - Number(exact(a.items[0])));
}
