import { useRef, useState } from 'react';
import { Icon } from './Icon.tsx';
import { request, type FileCardData } from './api.ts';

function formatSize(bytes: number) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return Math.ceil(bytes / 1024) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

export function FileCard({ file, remove }: { file: FileCardData; remove?: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState('');
  const extension = /\.([a-z0-9]{1,8})$/i.exec(file.name)?.[1]?.toUpperCase() ?? '文件';
  const color = ['XLS', 'XLSX', 'CSV', 'TSV'].includes(extension) ? 'green'
    : ['PDF', 'PPT', 'PPTX'].includes(extension) ? 'red' : 'blue';
  const meta = extension + ' · ' + formatSize(file.size);
  async function open() {
    dialog.current?.showModal();
    setPreview('正在读取…');
    try {
      const blob = file.local ?? await (await request(file.url!)).blob();
      const sample = new Uint8Array(await blob.slice(0, 128 * 1024).arrayBuffer());
      let text = '';
      if (!sample.includes(0)) {
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(sample, { stream: sample.length < blob.size }); }
        catch { /* Binary file. */ }
      }
      setPreview(text ? text + (sample.length < blob.size ? '\n\n… 预览已截断，下载可查看完整内容' : '') : '此格式暂不支持预览，请下载原文件查看。');
    } catch { setPreview('无法读取附件，请重试。'); }
  }
  function download() {
    const link = document.createElement('a');
    link.download = file.name;
    link.href = file.local ? URL.createObjectURL(file.local) : file.url!;
    link.click();
    if (file.local) setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
  }
  return <div className="file-card">
    <button className="file-open" type="button" onClick={open} title={file.name} aria-label={'查看 ' + file.name}>
      <span className={'file-icon ' + color}><Icon name="file" /></span>
      <span className="file-info"><strong dir="auto">{file.name}</strong><small>{meta}</small></span>
    </button>
    {remove ? <button className="remove-file" type="button" aria-label={'移除 ' + file.name} onClick={remove}>×</button>
      : <button className="file-download" type="button" aria-label={'下载 ' + file.name} onClick={download}><Icon name="download" /></button>}
    <dialog ref={dialog} className="file-viewer" aria-label={file.name} onClose={() => setPreview('')}>
      <header><strong dir="auto">{file.name}</strong><button type="button" aria-label="关闭文件" onClick={() => dialog.current?.close()}>×</button></header>
      <pre>{preview}</pre>
      <footer>{meta}<button type="button" onClick={download}><Icon name="download" />下载原文件</button></footer>
    </dialog>
  </div>;
}
