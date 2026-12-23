import { BudgetPricingSection, type BudgetPricingSectionProps } from './BudgetPricingSection'
import { ModelIntelligenceSection } from './ModelIntelligenceSection'
import type { ModelReportData, ModelsCostSubView, ReportModel } from '../types'

interface ModelsAndCostSectionProps extends BudgetPricingSectionProps {
  subView: ModelsCostSubView
  onSubViewChange: (view: ModelsCostSubView) => void
  reportData: ModelReportData | null
  reportLoading: boolean
  activeModel: string
  onSelectModel: (row: ReportModel) => void
  onClearModel: () => void
}

export function ModelsAndCostSection({
  subView,
  onSubViewChange,
  reportData,
  reportLoading,
  activeModel,
  onSelectModel,
  onClearModel,
  ...budgetProps
}: ModelsAndCostSectionProps) {
  const alertCount = budgetProps.budget?.alerts?.length || 0
  const unpricedCount = budgetProps.pricing?.unpriced_db_models?.length || 0

  return (
    <div className="awbStack">
      <div className="awbWorkspaceSwitchBar" role="tablist" aria-label="模型与成本子工作区">
        <div className="awbSegmented awbSegmentedLg">
          <button
            type="button"
            role="tab"
            aria-selected={subView === 'models'}
            className={subView === 'models' ? 'is-active' : ''}
            onClick={() => onSubViewChange('models')}
          >
            <span>模型效率与 24h 节律</span>
            {reportData?.models?.length != null && (
              <em className="awbTabCount tnum">{reportData.models.length}</em>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subView === 'cost'}
            className={subView === 'cost' ? 'is-active' : ''}
            onClick={() => onSubViewChange('cost')}
          >
            <span>成本归因、预算与定价校准</span>
            {alertCount > 0 ? (
              <span className="awbTag is-warn tnum">{alertCount} 预警</span>
            ) : unpricedCount > 0 ? (
              <em className="awbTabCount tnum">{unpricedCount} 待定价</em>
            ) : null}
          </button>
        </div>
        <span className="awbMutedText">
          {subView === 'models'
            ? '点击任意模型扇区或排行条即可联动筛选全站指标与对话列表'
            : '支持等效 API 价值与实际订阅账单双口径核算、预算阈值告警与官网费率同步'}
        </span>
      </div>

      {subView === 'models' ? (
        <ModelIntelligenceSection
          data={reportData}
          loading={reportLoading}
          activeModel={activeModel}
          onSelectModel={onSelectModel}
          onClearModel={onClearModel}
        />
      ) : (
        <BudgetPricingSection {...budgetProps} />
      )}
    </div>
  )
}
