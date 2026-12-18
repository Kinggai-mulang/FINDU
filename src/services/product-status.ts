import type { ProductRecord } from '../../contracts/products';

export const productBusy = (record: ProductRecord) => record.job.status === 'queued' || record.job.status === 'running';

export function productStatus(record: ProductRecord): {
  type: 'info' | 'warning' | 'success';
  title: string;
  detail: string;
} {
  const kind = record.job.request.jobKind ?? record.manifest?.jobKind ?? record.plan?.jobKind ?? 'prepare';
  const transfers = Object.values(record.progress?.transfers ?? {});
  const processedCount = transfers.length;
  const okCount = record.manifest?.counts?.ok ?? transfers.filter((t) => t.status === 'ok').length;
  const totalCount = record.manifest?.counts?.total ?? Object.keys(record.plan?.tasks ?? {}).length;

  if (kind === 'batch_products' || kind === 'batch_observations') {
    const readyOpts = record.manifest?.results.filter((r) => r.status === 'ready' && r.opt) ?? [];
    if (productBusy(record)) {
      const phase = record.progress?.phase;
      if (phase?.title) {
        return {
          type: 'info',
          title: phase.title,
          detail: phase.detail,
        };
      }
      return {
        type: 'info',
        title: kind === 'batch_products' ? '正在并发测速并批量下载产品' : '正在并发下载并自动转换测站观测',
        detail:
          totalCount > 0
            ? `已处理 ${processedCount} / ${totalCount} 项（成功 ${okCount} 项）；单文件异常自动隔离并切换镜像。`
            : '正在探测多源镜像延迟并建立按天目录索引…',
      };
    }
    if (record.job.status === 'cancelled') {
      return {
        type: 'warning',
        title: `任务已取消（已保留 ${okCount} 项完成文件）`,
        detail: '已落盘和已缓存的文件全部保留，点击重试可断点续传剩余条目。',
      };
    }
    if (record.manifest?.ready || (totalCount > 0 && okCount === totalCount)) {
      return {
        type: 'success',
        title:
          readyOpts.length > 0
            ? `批量观测与共用产品 OPT 全部就绪（${okCount} 站 · ${readyOpts.length} 个解算方案）`
            : `批量下载全部完成（共 ${okCount} 项通过校验）`,
        detail:
          readyOpts.length > 0
            ? '观测（obs/）、全天单份共用精密产品（products/）与各站配置（opts/）已分目录归档，可直接送入后处理批量解算。'
            : '文件已按 <年>/<年积日> 归档保存并写入本地复用缓存；可直接打开目录查看。',
      };
    }
    if (readyOpts.length > 0) {
      const skippedCount = Math.max(0, totalCount - okCount);
      return {
        type: 'success',
        title: `已生成 ${readyOpts.length} 个测站解算方案（成功下载 ${okCount} / ${totalCount} 站，${skippedCount} 站未发布已跳过）`,
        detail:
          '可用测站已统一配齐单份共用精密产品（products/）并输出独立配置（opts/），可直接点击「送入后处理」开始解算；缺失站可稍后重试补齐。',
      };
    }
    if (okCount > 0) {
      const missingCount =
        record.manifest?.counts?.missing ??
        transfers.filter((t) => t.status === 'missing' || t.status === 'authentication').length;
      const invalidCount = record.manifest?.counts?.invalid ?? transfers.filter((t) => t.status === 'invalid').length;
      const networkCount =
        record.manifest?.counts?.network ??
        transfers.filter((t) => t.status === 'network' || t.status === 'rate_limited').length;
      if (networkCount === 0 && (missingCount > 0 || invalidCount > 0)) {
        const reasons: string[] = [];
        if (missingCount > 0) reasons.push(`${missingCount} 项源端确认未发布`);
        if (invalidCount > 0) reasons.push(`${invalidCount} 项源端空文件/无效`);
        return {
          type: 'warning',
          title: `部分完成 · 已成功保存 ${okCount} / ${totalCount} 项（${reasons.join(' · ')}）`,
          detail: `已通过多源核验，剩余 ${missingCount + invalidCount} 项在全部可用镜像均未发布或为空文件（无需重复重试）；已下载文件已独立落盘。`,
        };
      }
      if (networkCount > 0 || missingCount > 0 || invalidCount > 0) {
        const parts: string[] = [];
        if (missingCount > 0) parts.push(`源端无数据 ${missingCount}`);
        if (invalidCount > 0) parts.push(`源端无效 ${invalidCount}`);
        if (networkCount > 0) parts.push(`网络/限流 ${networkCount}`);
        return {
          type: 'warning',
          title: `部分完成 · 已成功保存 ${okCount} / ${totalCount} 项（${parts.join(' · ')}）`,
          detail:
            networkCount > 0
              ? `成功文件已独立落盘；点击「重试未完成项」将补下 ${networkCount} 项网络/限流失败条目，已落盘文件自动秒跳过。`
              : '成功文件已独立落盘且不受失败项影响；点击重试将仅补下缺项。',
        };
      }
      return {
        type: 'warning',
        title: `部分完成 · 已成功保存 ${okCount} / ${totalCount} 项`,
        detail: '成功文件已独立落盘且不受失败项影响；未完成项多为源端尚未发布或瞬时波动，点击重试将仅补下缺项。',
      };
    }
    return {
      type: 'warning',
      title: '尚未取得所选日期的数据文件',
      detail: '展开下方详情查看具体原因。若所选日期过新尚未发布，可调整日期或切换快速/超快速等级后重试。',
    };
  }

  const ready = record.manifest?.results.filter((result) => result.status === 'ready' && result.opt) ?? [];
  if (!ready.length) {
    if (productBusy(record))
      return {
        type: 'info',
        title: '正在竞速下载并准备配套产品',
        detail: '识别观测时段后自动优选最快可用镜像并校验产品覆盖。',
      };
    return {
      type: 'warning',
      title: '尚无可用配置',
      detail: '展开文件状态查看缺项。网络波动可点击重试（已完成文件直接复用缓存）；未发布产品可换快速等级。',
    };
  }
  if (ready.some((result) => result.preparationLevel === 'basic'))
    return {
      type: 'warning',
      title: '配置可用 · 存在缺项',
      detail: '轨道与钟差已就绪并生成可运行配置；缺失配套对应的固定或改正能力见下方提示。',
    };
  const unconfirmed = Object.values(record.progress?.transfers ?? {}).some(
    (transfer) => transfer.antenna && !transfer.antenna.explicit && !transfer.antenna.versionChecked,
  );
  if (unconfirmed)
    return {
      type: 'warning',
      title: '配置可用 · 产品版本未联网确认',
      detail: '正在使用通过校验的本地或缓存产品；恢复联网后可重试检查。有效期合格不代表版本最新。',
    };
  return {
    type: 'success',
    title: '配置可用',
    detail: '已通过配套检查，可一键送入后处理。指定本地文件保持固定版本；来源与有效期见下方。',
  };
}
