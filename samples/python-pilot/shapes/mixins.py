class Base:
    def describe(self): pass


class Left(Base):
    def describe(self): pass


class Right(Base):
    def describe(self): pass


class Both(Left, Right):
    def describe(self): pass


def helper(): pass
