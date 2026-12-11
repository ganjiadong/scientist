/**
 * R8b · 分支工作区按 scope 切换（`workspaceForScope` / `mergeSelectedBranch`）
 *
 * 断言：
 * 1. 两个 idea 作用域写同名文件互不影响（各自落在 `branches/<scope>/`）；
 * 2. `idea_selector` 选中后合并回主工作区（主工作区内容 = 选中分支），并推 `branch_merged`；
 * 3. `workflow_version===1` 的 legacy run 仍用单一工作区（不建 `branches/`）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { toolCall } from '../../agent/__tests__/helpers'
import { makeHarness } from './engineHarness'

function coderSubmit(summary: string, metric: number) {
  return {
    summary,
    primary_metric: 'val_score',
    primary_metric_value: metric,
    notes: summary,
  }
}

test('branchWorkspaceWiring: 两个 scope 同名文件互不影响，合并后主工作区 = 选中分支', async () => {
  const h = makeHarness({
    role: 'subset_coder',
    prepare: (run) => {
      run.state.current_scope_key = 'idea_1'
      // 预先排好三步（避免 `runOneStep` 在队列空时把 run 收尾）
      run.pendingQueue.push('subset_coder', 'idea_selector')
    },
    script: (index) => {
      if (index === 0) {
        return {
          tool_calls: [
            toolCall('w1', 'write_file', {
              path: 'workspace/train.py',
              content: 'lr = 1e-4\n',
              mode: 'create',
            }),
          ],
        }
      }
      if (index === 1) return { tool_calls: [toolCall('s1', 'submit_result', coderSubmit('idea_1 实现完成', 0.81))] }
      if (index === 2) {
        return {
          tool_calls: [
            toolCall('w2', 'write_file', {
              path: 'workspace/train.py',
              content: 'lr = 3e-4\n',
              mode: 'create',
            }),
          ],
        }
      }
      if (index === 3) return { tool_calls: [toolCall('s2', 'submit_result', coderSubmit('idea_2 实现完成', 0.83))] }
      return {
        tool_calls: [
          toolCall('sel', 'submit_result', {
            summary: '选择 idea_2：增益相同但成本更低',
            verdict: 'Good',
            selected: {
              idea_id: 'idea_2',
              title: '稀疏路由头',
              novelty_score: 7,
              rationale: '增益相同但成本更低',
            },
            cost_efficiency_note: 'idea_2 与 idea_1 增益接近，但成本低 40%',
          }),
        ],
      }
    },
  })
  try {
    // ---- 作用域 idea_1
    await h.step()
    // ---- 作用域 idea_2
    h.run.state.current_scope_key = 'idea_2'
    await h.step()

    const branch1 = path.join(h.temp.root, 'branches', 'idea_1', 'workspace', 'train.py')
    const branch2 = path.join(h.temp.root, 'branches', 'idea_2', 'workspace', 'train.py')
    assert.equal(fs.readFileSync(branch1, 'utf-8').trim(), 'lr = 1e-4')
    assert.equal(fs.readFileSync(branch2, 'utf-8').trim(), 'lr = 3e-4')
    // 主工作区此时还没被污染
    assert.equal(h.temp.exists('workspace/train.py'), false, '分支写入不应落到主工作区')

    // ---- idea_selector 选中 idea_2 → 合并回主工作区
    h.run.state.current_scope_key = '__run__'
    await h.step()

    assert.equal(fs.readFileSync(path.join(h.temp.root, 'workspace/train.py'), 'utf-8').trim(), 'lr = 3e-4')
    assert.equal((h.run.state.h_best as { idea_id?: string } | null)?.idea_id, 'idea_2')
    const merged = h.run.events.filter((event) => event.event_type === 'branch_merged')
    assert.equal(merged.length, 1)
    assert.equal(merged[0].payload.scope_key, 'idea_2')
    assert.deepEqual(merged[0].payload.copied, ['workspace/train.py'])
    assert.deepEqual(merged[0].payload.conflicts, [])
    // 成本维度写回 state（R8 §3.9）
    assert.match(String(h.run.state.cost_efficiency_note ?? ''), /成本低 40%/)
  } finally {
    h.cleanup()
  }
})

test('branchWorkspaceWiring: legacy（workflow_version=1）仍用单一工作区', async () => {
  const h = makeHarness({
    role: 'subset_coder',
    workflowVersion: 1,
    prepare: (run) => {
      run.state.current_scope_key = 'idea_1'
    },
    script: (index) => {
      if (index === 0) {
        return {
          tool_calls: [
            toolCall('w1', 'write_file', {
              path: 'workspace/legacy.py',
              content: 'print("legacy")\n',
              mode: 'create',
            }),
          ],
        }
      }
      return { tool_calls: [toolCall('s1', 'submit_result', coderSubmit('legacy 直接写主工作区', 0.8))] }
    },
  })
  try {
    await h.step()
    assert.equal(fs.readFileSync(path.join(h.temp.root, 'workspace/legacy.py'), 'utf-8').trim(), 'print("legacy")')
    assert.equal(fs.existsSync(path.join(h.temp.root, 'branches')), false, 'legacy run 不应建立分支目录')
  } finally {
    h.cleanup()
  }
})
