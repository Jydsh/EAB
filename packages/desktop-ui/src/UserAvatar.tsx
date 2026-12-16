interface UserAvatarProps {
  src?: string
  name?: string
  className?: string
  fallback?: string
}

/** 有头像时显示照片，没有时退回姓名首字；尺寸和底色由外层 class 控制。 */
export function UserAvatar({ src, name, className = '', fallback }: UserAvatarProps) {
  const initial = (fallback || name || 'E').trim().slice(0, 1) || 'E'
  return (
    <span className={`${className}${src ? ' has-photo' : ''}`}>
      {src ? <img src={src} alt={name ? `${name}的头像` : '头像'} /> : initial}
    </span>
  )
}
