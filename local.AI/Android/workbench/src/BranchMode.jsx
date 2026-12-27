import React from "react";
import {GitFork} from "lucide-react";
import "./branchMode.css";

export function BranchMode({config, name, onChange, disabled}) {
  const mode = config?.enabled ? "branch" : "off";
  return <label className="branch-mode">
    <span><GitFork size={17}/>{name ? "项目模式" : "当前项目"}</span>
    <select aria-label={name ? "项目模式" : "当前项目模式"} name={name} disabled={disabled}
      {...(onChange ? {value: mode, onChange: event => onChange(event.target.value)} : {defaultValue:mode})}>
      <option value="off">普通模式</option>
      <option value="branch">分支模式</option>
    </select>
  </label>;
}
