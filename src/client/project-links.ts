import { createElement as h } from "react";

export function projectLinks() {
  const starLink = h(
    "a",
    {
      href: "https://github.com/4Nz/dsh-conch",
      target: "_blank",
      rel: "noopener noreferrer",
      className: "btn-star",
      "data-dsh-part": "star-link",
      "aria-label": "点个 Star",
      title: "前往 GitHub 为 Conch 海螺点个 Star",
    },
    h(
      "span",
      { className: "star-ico", "aria-hidden": "true" },
      h(
        "svg",
        {
          viewBox: "0 0 24 24",
          width: "13",
          height: "13",
          fill: "currentColor",
          xmlns: "http://www.w3.org/2000/svg",
        },
        h("path", {
          d: "M12 2.4l2.92 5.91 6.53.95-4.72 4.6 1.11 6.5L12 17.28l-5.84 3.08 1.11-6.5-4.72-4.6 6.53-.95L12 2.4z",
        }),
      ),
    ),
    "点个 Star",
  );

  const issueLink = h(
    "a",
    {
      href: "https://github.com/4Nz/dsh-conch/issues/new",
      target: "_blank",
      rel: "noopener noreferrer",
      className: "btn-feedback",
      "data-dsh-part": "issue-link",
      "aria-label": "反馈 Issue",
      title: "前往 GitHub 提交问题或反馈",
    },
    h(
      "span",
      { className: "issue-ico", "aria-hidden": "true" },
      h(
        "svg",
        {
          viewBox: "0 0 24 24",
          width: "14",
          height: "14",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: "1.8",
          strokeLinecap: "round",
          strokeLinejoin: "round",
          xmlns: "http://www.w3.org/2000/svg",
        },
        h("path", { d: "M12 3.5 20 8v8l-8 4.5L4 16V8l8-4.5Z" }),
        h("path", { d: "M12 8v5m0 3h.01" }),
      ),
    ),
    "反馈 Issue",
  );

  return [starLink, issueLink];
}
